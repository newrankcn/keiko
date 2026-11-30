import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { KeikoDesktopBundleManifest, KeikoSelectedDistribution } from '@keiko/protocol/gateway'
import { isKeikoDistributionBinary } from '@keiko/protocol/gateway'
import { assertSelectedDistribution, downloadDistributionArtifact } from './distribution-client.js'
import { distributionZipInventory, verifyExtractedZip } from './distribution-archive.js'
import { verifyDesktopBundleDirectory } from './desktop-bundle.js'
import { assertOwnedProgramDirectory } from './service-installation.js'
import { readBinaryHeader } from './service-bundle.js'
import { assertUpdatePath } from './web-update-state.js'
import { assertResourceCommandsSettled, executeResourceCommand as execute } from './resource-command.js'
import { updateError } from './update-error.js'

const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex')
const ps = (value: string) => "'" + value.replace(/'/g, "''") + "'"

/**
 * 桌面协调器的完整候选准备；下载和静态核验期间旧应用保持运行，不执行安装器或启动候选。
 * macOS 返回已完整核验 APP；Windows 返回摘要/签名已核验的完整 EXE，安装后的资源仍须再次核验。
 */
export async function prepareDesktopDistribution(candidate: KeikoSelectedDistribution, parent: string,
  signal?: AbortSignal): Promise<{ directory: string; application: string; bundle?: KeikoDesktopBundleManifest; dispose(): void }> {
  assertSelectedDistribution(candidate)
  if (candidate.manifest.kind !== 'desktop' || candidate.manifest.target !== `${process.platform}-${process.arch}` ||
      !['darwin', 'win32'].includes(process.platform)) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '候选不是本机架构的完整桌面应用。')
  assertUpdatePath(parent, true)
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  assertOwnedProgramDirectory(parent)
  const directory = fs.mkdtempSync(path.join(parent, '.desktop-candidate-'))
  const dispose = () => { assertResourceCommandsSettled(); fs.rmSync(directory, { recursive: true, force: true }) }
  try {
    const archive = path.join(directory, process.platform === 'darwin' ? 'application.zip' : 'application-setup.exe')
    const artifact = await downloadDistributionArtifact(candidate, 'update', archive, signal)
    if (process.platform === 'win32') {
      // Inno 的引导 EXE 可以是 x86，只读文件头检查 MZ/PE 格式，避免把整包读进内存；安装后仍须核对完整资源。
      const bytes = readBinaryHeader(archive)
      const pe = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : -1
      if (!artifact.path.endsWith('-setup.exe') || bytes[0] !== 0x4d || bytes[1] !== 0x5a || pe < 64 || pe + 6 > bytes.length ||
          bytes.readUInt32LE(pe) !== 0x00004550 || ![0x14c, 0x8664, 0xaa64].includes(bytes.readUInt16LE(pe + 4))) {
        throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Windows 更新必须为完整 EXE 安装器。')
      }
      await verifyWindowsDesktopSignature(archive, candidate, signal)
      return { directory, application: archive, dispose }
    }
    if (!artifact.path.endsWith('.zip')) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'macOS 更新必须为完整 APP ZIP。')
    const inventory = desktopZipInventory(archive)
    const payload = path.join(directory, 'payload')
    fs.mkdirSync(payload, { mode: 0o700 })
    await execute('/usr/bin/tar', ['-xpf', archive, '-C', payload, '--no-same-owner'], { signal, timeout: 120_000 })
    signal?.throwIfAborted()
    verifyExtractedZip(payload, inventory)
    const application = path.join(payload, 'Keiko.app')
    const bundle = await verifyMacDesktopApplication(application, candidate, directory, signal)
    return { directory, application, bundle, dispose }
  } catch (error) { dispose(); throw error }
}

/** 中断恢复重用原固定候选；每次重新核对归档和展开内容，不下载渠道当前指向的其他包。 */
export async function verifyPreparedDesktopDistribution(candidate: KeikoSelectedDistribution, directory: string,
  signal?: AbortSignal, relocatedApplication?: string): Promise<string> {
  assertSelectedDistribution(candidate)
  assertOwnedProgramDirectory(directory)
  const artifact = candidate.manifest.artifacts.find((item) => item.purpose.includes('update'))
  if (!artifact) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '缺少完整应用更新产物。')
  const archive = path.join(directory, process.platform === 'darwin' ? 'application.zip' : 'application-setup.exe')
  assertUpdatePath(archive)
  const stat = fs.lstatSync(archive)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== artifact.size) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '恢复候选的归档大小不符。')
  const digest = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(archive)) { signal?.throwIfAborted(); digest.update(chunk) }
  if (digest.digest('hex') !== artifact.sha256) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '恢复候选的归档摘要不符。')
  if (process.platform === 'win32') { await verifyWindowsDesktopSignature(archive, candidate, signal); return archive }
  const inventory = desktopZipInventory(archive)
  const payload = path.join(directory, 'payload')
  const application = relocatedApplication ?? path.join(payload, 'Keiko.app')
  assertUpdatePath(application, true)
  if (relocatedApplication) verifyExtractedZip(application, inventory, 'Keiko.app')
  else verifyExtractedZip(payload, inventory)
  await verifyMacDesktopApplication(application, candidate, directory, signal)
  return application
}

/** 已签名安装不允许退回 unsigned 或更换发布者；同一发布者的有效证书续期仍可随完整发行升级。 */
export async function assertDesktopSignerContinuity(currentApplication: string, candidateApplication: string,
  candidate: KeikoSelectedDistribution, signal?: AbortSignal): Promise<void> {
  if (process.platform === 'darwin') {
    const original = await execute('/usr/bin/codesign', ['--display', '--verbose=2', currentApplication], { signal })
    if (/^Signature=adhoc\r?$/m.test(original.stderr)) return
    if (candidate.manifest.signing.status !== 'signed') throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '已正式签名的应用不能通过更新降为 unsigned。')
    const next = await execute('/usr/bin/codesign', ['--display', '--verbose=2', candidateApplication], { signal })
    const authority = /^TeamIdentifier=([A-Z0-9]+)\r?$/m.exec(original.stderr)?.[1]
    if (!authority || /^TeamIdentifier=([A-Z0-9]+)\r?$/m.exec(next.stderr)?.[1] !== authority) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '候选 APP 的签名团队与当前应用不一致。')
  } else {
    // 合并原应用与候选文件的签名查询为单次 PowerShell 调用，减少冷启动开销。
    const [original, next] = await windowsDesktopSignatures([path.join(currentApplication, 'Keiko.exe'), candidateApplication], signal)
    assertWindowsDesktopSignature(next!, candidate)
    if (original!.status === 'NotSigned' && !original!.certificate) return
    if (original!.status !== 'Valid' || next!.status !== 'Valid' || !original!.subject || original!.subject !== next!.subject) {
      throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '候选安装器的签名发布者与当前应用不一致。')
    }
  }
}

/** 核验待暂存或恢复的 APP 的签名封印、发行身份、核心资源及本机最低系统要求。 */
export async function verifyMacDesktopApplication(application: string, candidate: KeikoSelectedDistribution, scratch: string,
  signal?: AbortSignal): Promise<KeikoDesktopBundleManifest> {
  if (process.platform !== 'darwin' || candidate.manifest.kind !== 'desktop') throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'APP 校验仅支持 macOS 桌面候选。')
  assertUpdatePath(application, true)
  const resources = path.join(application, 'Contents/Resources')
  const bundle = verifyDesktopBundleDirectory(resources, candidate.manifest)
  if (bundle.source !== candidate.source) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '应用内声明的发行源与固定候选不一致。')
  const host = path.join(application, 'Contents/MacOS/Keiko')
  assertUpdatePath(host)
  if (!isKeikoDistributionBinary(readBinaryHeader(host), candidate.manifest.target)) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'APP 宿主架构不匹配。')
  await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', application], { signal, timeout: 120_000 })
  if (candidate.manifest.signing.status === 'signed') {
    const certificate = await macDesktopCertificate(application, scratch, signal)
    if (certificate !== candidate.manifest.signing.certificateSha256) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'APP 实际签名证书与发行清单不符。')
    await execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', application], { signal, timeout: 120_000 })
  } else {
    const signature = await execute('/usr/bin/codesign', ['--display', '--verbose=2', application], { signal })
    if (!/^Signature=adhoc\r?$/m.test(signature.stderr)) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'unsigned 桌面发行必须明确使用 ad-hoc 封印。')
  }
  const { stdout } = await execute('/usr/bin/sw_vers', ['-productVersion'], { signal })
  if (bundle.hostRuntime.kind !== 'system' || compareSystemVersions(stdout.trim(), bundle.hostRuntime.minimumSystemVersion) < 0) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '当前 macOS 版本低于候选应用的最低要求。')
  }
  return bundle
}

/** 提取实际叶证书的 DER 摘要；签名身份参数摘要不能代替可核验的证书。 */
export async function macDesktopCertificate(application: string, scratch: string, signal?: AbortSignal): Promise<string> {
  const directory = fs.mkdtempSync(path.join(scratch, '.certificate-'))
  try {
    const prefix = path.join(directory, 'signer-')
    await execute('/usr/bin/codesign', ['--display', '--extract-certificates', prefix, application], { signal })
    const file = prefix + '0'
    assertUpdatePath(file)
    return hash(fs.readFileSync(file))
  } finally { assertResourceCommandsSettled(); fs.rmSync(directory, { recursive: true, force: true }) }
}

/** Windows 在执行 EXE 前核验 Authenticode 信任及叶证书；unsigned 发行也不能冒用签名状态。 */
export async function verifyWindowsDesktopSignature(file: string, candidate: KeikoSelectedDistribution, signal?: AbortSignal): Promise<void> {
  assertWindowsDesktopSignature((await windowsDesktopSignatures([file], signal))[0]!, candidate)
}

function assertWindowsDesktopSignature(signature: { status?: string; certificate?: string | null }, candidate: KeikoSelectedDistribution): void {
  if (candidate.manifest.signing.status === 'signed'
    ? signature.status !== 'Valid' || signature.certificate !== candidate.manifest.signing.certificateSha256
    : signature.status !== 'NotSigned' || signature.certificate) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Windows 完整应用的签名状态、信任或证书与发行清单不符。')
  }
}

async function windowsDesktopSignatures(files: readonly string[], signal?: AbortSignal): Promise<{ status?: string; certificate?: string | null; subject?: string }[]> {
  for (const file of files) assertUpdatePath(file)
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $h=[Security.Cryptography.SHA256]::Create(); " +
    '$res=@(foreach($f in @(' + files.map(ps).join(',') + ')){' +
    '$s=Get-AuthenticodeSignature -LiteralPath $f; $cert=$null; ' +
    "if($s.SignerCertificate){$cert=[BitConverter]::ToString($h.ComputeHash($s.SignerCertificate.RawData)).Replace('-','').ToLowerInvariant()}; " +
    '@{status=$s.Status.ToString(); certificate=$cert; subject=$s.SignerCertificate.Subject}}); ' +
    'ConvertTo-Json -InputObject $res -Compress'], { signal })
  const signatures = JSON.parse(stdout) as { status?: string; certificate?: string | null; subject?: string }[]
  if (!Array.isArray(signatures) || signatures.length !== files.length || signatures.some((item) => typeof item?.status !== 'string')) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Windows 文件签名检查结果无效。')
  }
  return signatures
}

/** 桌面更新 ZIP 只允许完整 Keiko.app 下的普通文件。 */
function desktopZipInventory(archive: string) {
  const inventory = distributionZipInventory(archive)
  if ([...inventory.keys()].some((name) => !name.startsWith('Keiko.app/'))) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '桌面 ZIP 包含 Keiko.app 之外的文件。')
  }
  return inventory
}

function compareSystemVersions(left: string, right: string): number {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(left) || !/^\d+\.\d+\.\d+$/.test(right)) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '无法确认 macOS 系统版本。')
  const a = left.split('.').map(Number), b = right.split('.').map(Number)
  for (let index = 0; index < 3; index++) if ((a[index] ?? 0) !== b[index]) return (a[index] ?? 0) - b[index]!
  return 0
}

import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { KeikoDesktopSigningMode } from './gateway/desktop.js'
import type { KeikoUpdateChannel } from './gateway/update.js'

export const KEIKO_DESKTOP_APP_ID = 'cn.newrank.keiko.desktop'
// electron-builder 26 按 appId 生成的既有 GUID；与 electron-builder.yml 的 nsis.guid 一致，避免改变安装归属。
export const KEIKO_DESKTOP_WINDOWS_INSTALL_ID = '6dfee7a5-1996-5c09-bbc3-bc5ac7187df9'
export const KEIKO_DESKTOP_UPDATE_TARGETS = ['darwin-arm64', 'win32-x64'] as const
export const KEIKO_DESKTOP_UPDATE_MANIFEST_MAX = 16 * 1024

export type KeikoDesktopUpdateTarget = typeof KEIKO_DESKTOP_UPDATE_TARGETS[number]

/** 绑定完整产物身份；installSize 是安装阶段所需的未压缩文件字节数，不是下载大小。 */
export interface KeikoDesktopUpdateArtifact {
  signingMode: KeikoDesktopSigningMode
  file: string
  size: number
  installSize: number
  sha256: string
}

/** 桌面 v1 更新清单，独立于 electron-updater 的 YAML 及服务包的渠道协议。 */
export interface KeikoDesktopUpdateManifest {
  schemaVersion: 1
  appId: typeof KEIKO_DESKTOP_APP_ID
  version: string
  channel: KeikoUpdateChannel
  artifacts: Record<KeikoDesktopUpdateTarget, KeikoDesktopUpdateArtifact>
}

/** 从构建时固化的 SPKI PEM 取得 Ed25519 公钥，不接受私钥、远端证书或其他算法。 */
export function readKeikoDesktopUpdatePublicKey(pem: string): KeyObject {
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(pem.trim())) {
    throw new Error('桌面更新公钥必须为 Ed25519 SPKI PEM。')
  }
  const key = createPublicKey(pem.trim())
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('桌面更新公钥必须为 Ed25519 SPKI PEM。')
  return key
}

/** 版本与文件名在通过下方校验后才能用来构造固定的版本化地址。 */
export function keikoDesktopUpdateArtifactName(version: string, target: KeikoDesktopUpdateTarget): string {
  return `Keiko-${version}-${target}${target === 'darwin-arm64' ? '.app.tar.gz' : '-setup.exe'}`
}

export function keikoDesktopUpdateManifestName(channel: KeikoUpdateChannel): string {
  return `desktop-update-${channel}.json`
}

/** 校验签名清单的业务字段，供发布端在签名前、客户端在验签后复用。 */
export function isKeikoDesktopUpdateManifest(value: unknown): value is KeikoDesktopUpdateManifest {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.appId !== KEIKO_DESKTOP_APP_ID ||
      typeof value.version !== 'string' || !isRecord(value.artifacts)) return false
  const version = value.version
  const match = version.length <= 220 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:alpha|beta)(?:\.[0-9A-Za-z-]+)*))?$/.exec(version)
  if (!match || match[0] !== version || value.channel !== (match[4]?.split('.')[0] ?? 'stable') ||
      match[4]?.split('.').some((id) => /^0\d+$/.test(id))) return false
  const { artifacts } = value
  return Object.keys(artifacts).length === KEIKO_DESKTOP_UPDATE_TARGETS.length && KEIKO_DESKTOP_UPDATE_TARGETS.every((target) => {
    const item = artifacts[target]
    return isRecord(item) && (item.signingMode === 'unsigned' || item.signingMode === 'signed') &&
      item.file === keikoDesktopUpdateArtifactName(version, target) &&
      inByteRange(item.size, 2 ** 31 - 1) && inByteRange(item.installSize, 16 * 2 ** 30) &&
      typeof item.sha256 === 'string' && item.sha256.length === 64 && /^[a-f0-9]+$/.test(item.sha256)
  })
}

/** 先验签原始清单字节，再解析结构。包裹和 payload 都不允许隐式转码或超限读取。 */
export function verifyKeikoDesktopUpdateManifest(bytes: Buffer, key: KeyObject): KeikoDesktopUpdateManifest {
  if (bytes.length > KEIKO_DESKTOP_UPDATE_MANIFEST_MAX) throw new Error('桌面更新清单过大。')
  const envelope: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!isRecord(envelope)) throw new Error('桌面更新清单格式无效。')
  const payload = decodeBase64(envelope.payload)
  const signature = decodeBase64(envelope.signature)
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' || signature.length !== 64 ||
      !verify(null, payload, key, signature)) throw new Error('桌面更新清单签名无效。')
  const manifest: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
  if (!isKeikoDesktopUpdateManifest(manifest)) throw new Error('桌面更新清单内容无效。')
  return manifest
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function inByteRange(value: unknown, limit: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= limit
}

function decodeBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || !value) throw new Error('桌面更新清单编码无效。')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('桌面更新清单编码无效。')
  return bytes
}

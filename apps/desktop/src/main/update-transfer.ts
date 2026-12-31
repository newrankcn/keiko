import { createHash, type KeyObject } from 'node:crypto'
import { constants, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, statfs } from 'node:fs/promises'
import path from 'node:path'
import {
  KEIKO_DESKTOP_UPDATE_MANIFEST_MAX,
  keikoDesktopUpdateManifestName,
  verifyKeikoDesktopUpdateManifest,
  type KeikoDesktopUpdateArtifact,
  type KeikoDesktopUpdateManifest,
} from '@keiko/protocol/desktop-update'
import type { KeikoDistributionSourceId, KeikoUpdateChannel } from '@keiko/protocol/gateway'

export const GITHUB_RELEASES_PAGE = 'https://github.com/newrankcn/keiko/releases'
export const OSS_DESKTOP_FEED_BASE = 'https://niop-github-obj.newrank.cn/keiko/desktop'
export const DESKTOP_UPDATE_DISK_MARGIN = 64 * 1024 ** 2

const githubAssetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])

/** 仅直连当前预设发行源；逐跳验证，禁止降为 HTTP 或转往另一任意主机。 */
async function requestAsset(url: string, source: KeikoDistributionSourceId, fetchAsset: typeof fetch, signal: AbortSignal): Promise<Response> {
  let target = new URL(url)
  for (let hop = 0; hop <= 5; hop += 1) {
    const allowed = source === 'github'
      ? target.href.startsWith(`${GITHUB_RELEASES_PAGE}/download/`) || githubAssetHosts.has(target.hostname)
      : target.href.startsWith(`${OSS_DESKTOP_FEED_BASE}/`)
    if (!allowed || target.protocol !== 'https:' || target.port || target.username || target.password || target.hash) {
      throw new Error('桌面更新地址不在受信任的发行源范围内。')
    }
    const response = await fetchAsset(target.href, { signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    const next = response.headers.get('location')
    await response.body?.cancel()
    if (!next) throw new Error('桌面更新源返回无效的跳转。')
    target = new URL(next, target)
  }
  throw new Error('桌面更新源跳转次数过多。')
}

async function* readChunks(response: Response): AsyncGenerator<Uint8Array> {
  if (!response.body) throw new Error('桌面更新源返回空响应。')
  const reader = response.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** 只把 404 视为尚未发布独立清单；损坏或验签失败不得当作兼容回退。 */
export async function fetchDesktopUpdateManifest(
  source: KeikoDistributionSourceId,
  channel: KeikoUpdateChannel,
  key: KeyObject,
  fetchAsset: typeof fetch,
): Promise<KeikoDesktopUpdateManifest | null> {
  const name = keikoDesktopUpdateManifestName(channel)
  const url = source === 'github' ? `${GITHUB_RELEASES_PAGE}/download/channels/${name}` : `${OSS_DESKTOP_FEED_BASE}/${channel}/${name}`
  const response = await requestAsset(url, source, fetchAsset, AbortSignal.timeout(20_000))
  if (response.status !== 200) {
    await response.body?.cancel()
    if (response.status === 404) return null
    throw new Error(`无法获取桌面更新清单（HTTP ${response.status}）。`)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of readChunks(response)) {
    size += chunk.byteLength
    if (size > KEIKO_DESKTOP_UPDATE_MANIFEST_MAX) throw new Error('桌面更新清单过大。')
    chunks.push(chunk)
  }
  const manifest = verifyKeikoDesktopUpdateManifest(Buffer.concat(chunks), key)
  if (manifest.channel !== channel) throw new Error('桌面更新清单与所选通道不符。')
  return manifest
}

/** 待安装文件一律保存在桌面 userData 下的私有目录，不写入 Gateway 数据目录。 */
export function desktopUpdateCache(userData: string): string {
  return path.join(userData, 'desktop-updates')
}

/** 下载前检查本地暂存空间和流式校验长度／摘要，只返回完全匹配已签名清单的文件。 */
export async function downloadDesktopUpdate(
  source: KeikoDistributionSourceId,
  version: string,
  artifact: KeikoDesktopUpdateArtifact,
  userData: string,
  fetchAsset: typeof fetch,
  onProgress: (percent: number) => void,
): Promise<string> {
  const root = desktopUpdateCache(userData)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const cacheStat = await lstat(root)
  if (!cacheStat.isDirectory() || (process.platform !== 'win32' && (cacheStat.uid !== process.getuid?.() || (cacheStat.mode & 0o077) !== 0)) ||
      await realpath(root) !== path.join(await realpath(userData), 'desktop-updates')) {
    throw new Error('桌面更新缓存目录不安全。')
  }
  await assertDesktopUpdateDiskSpace(root, artifact.size + DESKTOP_UPDATE_DISK_MARGIN)
  const dir = await mkdtemp(path.join(root, 'update-'))
  const file = path.join(dir, artifact.file)
  const url = source === 'github'
    ? `${GITHUB_RELEASES_PAGE}/download/v${version}/${artifact.file}`
    : `${OSS_DESKTOP_FEED_BASE}/${version}/${artifact.file}`
  try {
    const response = await requestAsset(url, source, fetchAsset, AbortSignal.timeout(30 * 60_000))
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error(`无法下载桌面更新包（HTTP ${response.status}）。`)
    }
    const partial = `${file}.part`
    const handle = await open(partial, 'wx', 0o600)
    try {
      let size = 0
      const hash = createHash('sha256')
      for await (const chunk of readChunks(response)) {
        size += chunk.byteLength
        if (size > artifact.size) throw new Error('桌面更新包超过清单中登记的大小。')
        hash.update(chunk)
        await handle.writeFile(chunk)
        onProgress(Math.min(99, Math.floor(size * 100 / artifact.size)))
      }
      assertArtifactDigest(size, hash.digest('hex'), artifact)
    } finally {
      await handle.close()
    }
    await rename(partial, file)
    return file
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** 安装前重新从实际文件核对摘要，防止损坏缓存被安装器接手。 */
export async function assertVerifiedDesktopArtifact(file: string, artifact: KeikoDesktopUpdateArtifact): Promise<void> {
  const info = await lstat(file)
  if (!info.isFile() || info.size !== artifact.size) throw new Error('桌面更新包大小或类型不符。')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length
      if (size > artifact.size) throw new Error('桌面更新包超过清单中登记的大小。')
      hash.update(chunk)
    }
    assertArtifactDigest(size, hash.digest('hex'), artifact)
  } finally {
    await handle.close()
  }
}

function assertArtifactDigest(size: number, sha256: string, artifact: KeikoDesktopUpdateArtifact): void {
  if (size !== artifact.size || sha256 !== artifact.sha256) throw new Error('桌面更新包大小或摘要校验失败。')
}

/** 扣除文件系统保留块后检验当前用户的可用空间。 */
export async function assertDesktopUpdateDiskSpace(location: string, required: number): Promise<void> {
  const info = await statfs(location, { bigint: true })
  if (info.bavail * info.bsize < BigInt(required)) throw new Error('磁盘空间不足，无法准备桌面更新。')
}

/** 回收已完成的下载目录，失败记录只提醒一次；保留失败的安装包供人工修复。 */
export function takeDesktopUpdateResult(userData: string): string | undefined {
  const root = desktopUpdateCache(userData)
  let error: string | undefined
  try {
    const rootStat = lstatSync(root)
    if (!rootStat.isDirectory() || realpathSync(root) !== path.join(realpathSync(userData), 'desktop-updates')) return
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^update-[A-Za-z0-9]+$/.test(entry.name)) continue
      const dir = path.join(root, entry.name)
      const report = path.join(dir, 'result.txt')
      try {
        const files = readdirSync(dir)
        if (files.every((name) => name.endsWith('.part'))) {
          rmSync(dir, { recursive: true, force: true })
          continue
        }
        const stat = lstatSync(report)
        if (!stat.isFile() || stat.size > 64) continue
        const result = readFileSync(report, 'utf8').trim()
        if (result === 'ok') {
          // NSIS 可能还锁着自己；先删 EXE，失败时保留结果以供下次清理。
          const exe = files.find((name) => /^Keiko-[\w.-]+-win32-x64-setup\.exe$/.test(name))
          if (exe) unlinkSync(path.join(dir, exe))
          rmSync(dir, { recursive: true, force: true })
        } else if (result === 'failed') {
          error = '上次没有完成桌面更新。可重试，或使用发布页的同版安装包修复。'
          unlinkSync(report)
        }
      } catch { /* 正在交接、结果未写入或 Windows 仍锁定安装器；由下次启动再检查。 */ }
    }
  } catch { /* 首次运行未创建缓存目录。 */ }
  return error
}

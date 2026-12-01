import { execFileSync } from 'node:child_process'
import { keikoFetch as fetch } from '@keiko/protocol/http'
import {
  isKeikoDistributionSourceId, KEIKO_DISTRIBUTION_SOURCES,
  parseRegistryKeikoRelease, resolveKeikoDistributionSource, resolveKeikoDistributionUrl,
} from '@keiko/protocol/gateway'
import type { KeikoUpdateCheckResult } from '@keiko/protocol/gateway'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { StringDecoder } from 'node:string_decoder'
import { normalizeUpdateRegistry, updateError } from './update-support.js'
import { compareVersions } from './semver.js'
import { readNativeArtifact } from './service-manager/native-artifact.js'

const REQUEST_TIMEOUT_MS = 120_000
const STREAM_CONNECT_TIMEOUT_MS = 30_000
const STREAM_TOTAL_TIMEOUT_MS = 30 * 60_000
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

/** 通道沿用 npm dist-tag；stable/latest 统一保存为 stable。 */
export function normalizeDirectChannel(value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', 'Invalid Keiko channel')
  }
  return value === 'latest' ? 'stable' : value
}

/** 直接下载接受官方预置源名（github / newrankcn）或不含内嵌凭据的 HTTPS registry，避免明文传输认证信息。 */
export function directRegistry(value: string): string {
  const registry = normalizeUpdateRegistry(resolveKeikoDistributionSource(value))
  if (new URL(registry).protocol !== 'https:') {
    throw updateError('KEIKO_UPDATE_REGISTRY_INVALID', 'Direct installation requires an HTTPS registry')
  }
  return registry
}

/** 解析环境变量中的显式发行源；`KEIKO_REGISTRY` 优先于 `KEIKO_SOURCE`，两者皆未设置时返回 `undefined`。 */
export function environmentDistributionSource(): string | undefined {
  if (process.env.KEIKO_REGISTRY) return directRegistry(process.env.KEIKO_REGISTRY)
  if (process.env.KEIKO_SOURCE) {
    if (!isKeikoDistributionSourceId(process.env.KEIKO_SOURCE)) {
      throw updateError('KEIKO_UPDATE_REGISTRY_INVALID', `无效的 KEIKO_SOURCE：${process.env.KEIKO_SOURCE}（仅支持 github 或 newrankcn）。`)
    }
    return KEIKO_DISTRIBUTION_SOURCES[process.env.KEIKO_SOURCE]
  }
  return undefined
}

/** 读取用户 npm 认证配置；仅选择 URL 最长匹配的主机/路径，不读取项目或全局 npmrc。 */
export function registryAuthorization(url: URL, registry: string): string | undefined {
  const explicit = process.env.KEIKO_REGISTRY_AUTH
  if (explicit && url.href.startsWith(registry)) return checkedAuthorization(explicit)
  const userconfig = process.env.NPM_CONFIG_USERCONFIG ?? process.env.npm_config_userconfig ?? path.join(os.homedir(), '.npmrc')
  let content: string
  try { content = fs.readFileSync(userconfig, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'Cannot read the user npm authentication configuration')
  }
  const entries = new Map<string, Map<string, string>>()
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(\/\/[^=]+):(_authToken|_auth|username|_password)\s*=\s*(.*?)\s*$/.exec(line)
    if (!match) continue
    const realm = match[1]!.replace(/\/?$/, '/')
    const values = entries.get(realm) ?? new Map<string, string>()
    values.set(match[2]!, match[3]!)
    entries.set(realm, values)
  }
  const target = `//${url.host}${url.pathname}`
  const realm = [...entries.keys()].filter((key) => {
    const normalized = key.endsWith('/') ? key : `${key}/`
    return target.startsWith(normalized)
  }).sort((a, b) => b.length - a.length)[0]
  if (!realm) return undefined
  const values = new Map([...entries.get(realm)!].map(([key, raw]) => [key,
    raw.replace(/^(['"])(.*)\1$/, '$2').replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, name: string) => {
      const replacement = process.env[name]
      if (replacement === undefined) throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'An npm authentication environment variable is missing')
      return replacement
    }),
  ]))
  if ([...values.values()].some((value) => /[\u0000-\u001f\u007f]/.test(value))) {
    throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'Invalid npm authentication value')
  }
  if (values.get('_authToken')) return checkedAuthorization(`Bearer ${values.get('_authToken')}`)
  if (values.get('_auth')) {
    decodeBase64(values.get('_auth')!)
    return checkedAuthorization(`Basic ${values.get('_auth')}`)
  }
  if (values.has('username') && values.has('_password')) {
    const username = values.get('username')!
    const password = decodeBase64(values.get('_password')!).toString('utf8')
    if (!username || username.includes(':') || /[\u0000-\u001f\u007f]/.test(password)) {
      throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'Invalid npm username or password')
    }
    const credentials = `${username}:${password}`
    return checkedAuthorization(`Basic ${Buffer.from(credentials).toString('base64')}`)
  }
  throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'The matching npm authentication configuration is incomplete')
}

function decodeBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'Invalid npm Basic authentication encoding')
  }
  return Buffer.from(value, 'base64')
}

function checkedAuthorization(value: string): string {
  if (!/^(Bearer|Basic) [^\s\u0000-\u001f\u007f]+$/.test(value)) {
    throw updateError('KEIKO_REGISTRY_AUTH_INVALID', 'Invalid registry Authorization value')
  }
  return value
}

/** 新完整包仅接受下载根内的显式 Keiko HTTP 凭据，不读取或继承 npm 认证配置。 */
function distributionAuthorization(url: URL, source: string): string | undefined {
  const explicit = process.env.KEIKO_REGISTRY_AUTH
  return explicit && url.href.startsWith(source) ? checkedAuthorization(explicit) : undefined
}

/** 每次重定向重新匹配认证范围；npm 配置仅供历史分发使用，不输出凭据或签名 URL。 */
async function registryResponse(
  address: string,
  registry: string,
  interrupted?: AbortSignal,
  useNpmConfiguration = true,
  stream = false,
): Promise<Response> {
  let url = new URL(address)
  const totalTimeout = AbortSignal.timeout(stream ? STREAM_TOTAL_TIMEOUT_MS : REQUEST_TIMEOUT_MS)
  const baseSignal = interrupted ? AbortSignal.any([totalTimeout, interrupted]) : totalTimeout
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw updateError('KEIKO_UPDATE_DOWNLOAD_INVALID', 'Invalid registry download URL')
    }
    const authorization = useNpmConfiguration ? registryAuthorization(url, registry) : distributionAuthorization(url, registry)
    const connectController = stream ? new AbortController() : undefined
    const connectTimer = connectController
      ? setTimeout(() => connectController.abort(updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', '下载连接建立超时。')), STREAM_CONNECT_TIMEOUT_MS)
      : undefined
    const requestSignal = connectController ? AbortSignal.any([baseSignal, connectController.signal]) : baseSignal
    let response: Response
    try {
      response = await fetch(url, { redirect: 'manual', signal: requestSignal, headers: {
        Accept: stream ? 'application/octet-stream, */*' : 'application/json, */*',
        'User-Agent': 'keiko-updater',
        ...(authorization ? { Authorization: authorization } : {}),
      } })
      // 响应头已到达后解除连接超时，正文流式阶段由总上限与停滞超时控制。
      clearTimeout(connectTimer)
    } catch {
      clearTimeout(connectTimer)
      interrupted?.throwIfAborted()
      throw updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', 'Registry request failed or timed out')
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) break
      url = new URL(location, url)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw updateError(response.status === 401 || response.status === 403 ? 'KEIKO_REGISTRY_AUTH_REQUIRED' : 'KEIKO_UPDATE_REGISTRY_NOT_FOUND',
        `Download source returned HTTP ${response.status}; check source access permissions and availability of the selected release files`)
    }
    return response
  }
  throw updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', 'Registry redirect limit exceeded')
}

/**
 * 新格式发行客户端只请求下载根内的对象和显式 Keiko 凭据，完全独立于 npm 配置。
 * 自动支持 GitHub Releases 扁平资产直链与兼容静态 HTTPS 目录根两种布局。
 */
export function distributionResponse(
  source: string,
  relative: string,
  signal?: AbortSignal,
  options: { stream?: boolean } = {},
): Promise<Response> {
  const root = directRegistry(source)
  let targetUrl: string
  try {
    targetUrl = resolveKeikoDistributionUrl(root, relative)
  } catch {
    throw updateError('KEIKO_UPDATE_DOWNLOAD_INVALID', '发行对象路径无效。')
  }
  return registryResponse(targetUrl, root, signal, false, Boolean(options.stream))
}

/** 读取完整包元数据，兼容不提供包名下通道或版本子路径的 registry；保留正文限额和取消信号。 */
async function metadata(registry: string, name: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await registryResponse(`${registry}${name.replace('/', '%2F')}`, registry, signal)
  let text = ''
  let bytes = 0
  const decoder = new StringDecoder('utf8')
  if (!response.body) throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Registry response is empty')
  const stream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>)
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk as Uint8Array)
      bytes += buffer.length
      text += decoder.write(buffer)
      if (bytes > 8 * 1024 * 1024) {
        stream.destroy()
        throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Registry metadata is too large')
      }
    }
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  }
  text += decoder.end()
  try {
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch { throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Registry metadata is invalid') }
}

/** 以主包 dist-tags 为发布完成边界解析通道；stable 对应 latest，缺失通道明确失败，不回退其他通道。 */
export async function resolveDirectVersion(registry: string, channel: string, signal?: AbortSignal): Promise<string> {
  return (await resolveDirectRelease(registry, channel, signal)).latestVersion
}

/** 一次读取通道、精确版本说明及发布时间；还原 registry 省略的空基线，说明缺失或无效时省略。 */
export async function resolveDirectRelease(registry: string, channel: string, signal?: AbortSignal):
Promise<Pick<KeikoUpdateCheckResult, 'latestVersion' | 'releaseNotes' | 'publishedAt'>> {
  const value = await metadata(registry, 'keiko', signal)
  const tags = value['dist-tags'] as Record<string, unknown> | undefined
  if (value.name !== 'keiko' || !tags || typeof tags !== 'object' || Array.isArray(tags)) {
    throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Keiko package metadata is invalid')
  }
  const tag = channel === 'stable' ? 'latest' : channel
  if (!Object.hasOwn(tags, tag)) {
    throw updateError('KEIKO_UPDATE_CHANNEL_NOT_FOUND', `Keiko channel is unavailable: ${channel}`)
  }
  const version = tags[tag]
  if (typeof version !== 'string') {
    throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Keiko channel metadata is invalid')
  }
  compareVersions(version, version)
  const result: Pick<KeikoUpdateCheckResult, 'latestVersion' | 'releaseNotes' | 'publishedAt'> = { latestVersion: version }
  const versions = value.versions as Record<string, unknown> | undefined
  const manifest = versions?.[version] as Record<string, unknown> | undefined
  const notes = parseRegistryKeikoRelease(manifest?.keikoRelease)
  if (manifest?.name === 'keiko' && manifest.version === version && notes &&
      notes.version === version && notes.channel === (tag === 'latest' ? 'stable' : tag)) {
    try {
      if (notes.baseVersion === null || compareVersions(notes.baseVersion, version) < 0) result.releaseNotes = notes
    } catch { /* 说明基线无效时仍保留已确认的目标版本。 */ }
  }
  const publishedAt = (value.time as Record<string, unknown> | undefined)?.[version]
  if (typeof publishedAt === 'string' && Number.isFinite(Date.parse(publishedAt))) {
    result.publishedAt = new Date(publishedAt).toISOString()
  }
  return result
}

/** tar 解包前拒绝越界、重复路径、链接与特殊文件；归档只能包含指定根下的普通资源。 */
export function assertSafeArchive(archive: string, prefix = ''): void {
  const options = { encoding: 'utf8' as const, maxBuffer: 64 * 1024 * 1024, windowsHide: true }
  const entries = execFileSync('tar', ['-tf', archive], options).split(/\r?\n/).filter(Boolean)
  const names = new Set<string>()
  for (const entry of entries) {
    const name = entry.replace(/^\.\//, '').replace(/\/$/, '')
    if (!name || name === '.') continue
    if (/[\\:\u0000-\u001f\u007f]/.test(name) || name.startsWith('/') ||
      name.split('/').some((part) => !part || part === '.' || part === '..') ||
      (prefix && name !== prefix && !name.startsWith(`${prefix}/`)) ||
      (process.platform === 'win32' && (/[<>"|?*]/.test(name) ||
        name.split('/').some((part) => /[. ]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)))) ||
      names.has(process.platform === 'linux' ? name : name.toLowerCase())) {
      throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Archive contains an unsafe or duplicate path')
    }
    names.add(process.platform === 'linux' ? name : name.toLowerCase())
  }
  const listing = execFileSync('tar', ['-tvf', archive], options).split(/\r?\n/).filter(Boolean)
  if (listing.some((line) => !/^[-d]/.test(line))) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Archive contains a link or special file')
  }
}

/** 从平台包 versions 选择指定版本并校验完整产物；dispose 只删除本次临时目录，不修改已安装版本。 */
export async function downloadDirectArtifact(registry: string, version: string, signal?: AbortSignal): Promise<{ root: string; dispose(): void }> {
  const name = `@keiko/native-${process.platform}-${process.arch}`
  const packageMetadata = await metadata(registry, name, signal)
  const versions = packageMetadata.versions as Record<string, unknown> | undefined
  if (packageMetadata.name !== name || !versions || typeof versions !== 'object' || Array.isArray(versions)) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Platform package metadata does not match')
  }
  const value = versions[version] as Record<string, unknown> | undefined
  const dist = value?.dist as { tarball?: unknown; integrity?: unknown; shasum?: unknown } | undefined
  if (!value || value.name !== name || value.version !== version || !dist || typeof dist.tarball !== 'string') {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Platform package metadata does not match')
  }
  const sri = typeof dist.integrity === 'string' ? dist.integrity.split(/\s+/) : []
  const token = ['sha512', 'sha256'].flatMap((algorithm) => sri.filter((item) => item.startsWith(`${algorithm}-`)))[0]
  const algorithm = token?.split('-')[0] ?? 'sha1'
  const expected = token?.slice(algorithm.length + 1) ?? dist.shasum
  if (typeof expected !== 'string' || (token ? !/^[A-Za-z0-9+/]+={0,2}$/.test(expected) : !/^[a-f0-9]{40}$/i.test(expected))) {
    throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Platform package checksum is missing')
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-download-'))
  const dispose = () => fs.rmSync(temporary, { recursive: true, force: true })
  try {
    const archive = path.join(temporary, 'package.tgz')
    const response = await registryResponse(dist.tarball, registry, signal)
    if (!response.body) throw updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', 'Platform archive is empty')
    const hash = crypto.createHash(algorithm)
    let bytes = 0
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length
        if (bytes > MAX_ARCHIVE_BYTES) return callback(updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', 'Platform archive is too large'))
        hash.update(chunk)
        callback(null, chunk)
      },
    }), fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal })
    if (hash.digest(token ? 'base64' : 'hex') !== (token ? expected : expected.toLowerCase())) {
      throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Platform archive checksum does not match')
    }
    assertSafeArchive(archive, 'package')
    const outer = path.join(temporary, 'outer')
    fs.mkdirSync(outer)
    execFileSync('tar', ['-xf', archive, '-C', outer], { windowsHide: true })
    const packageRoot = path.join(outer, 'package')
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { name?: string; version?: string }
    const distribution = JSON.parse(fs.readFileSync(path.join(packageRoot, 'artifact/distribution.json'), 'utf8')) as {
      version?: string; platform?: string; arch?: string; digest?: string; archiveSha256?: string
    }
    const payload = path.join(packageRoot, 'artifact/payload.tar.gz')
    if (pkg.name !== name || pkg.version !== version || distribution.version !== version ||
      distribution.platform !== process.platform || distribution.arch !== process.arch ||
      crypto.createHash('sha256').update(fs.readFileSync(payload)).digest('hex') !== distribution.archiveSha256) {
      throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Platform distribution does not match')
    }
    assertSafeArchive(payload)
    const root = path.join(temporary, 'payload')
    fs.mkdirSync(root)
    execFileSync('tar', ['-xf', payload, '-C', root], { windowsHide: true })
    const manifest = readNativeArtifact(root)
    if (manifest.digest !== distribution.digest || manifest.version !== version) {
      throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', 'Native artifact digest does not match')
    }
    return { root, dispose }
  } catch (error) {
    try { dispose() } catch { /* 清理失败保留临时目录，不掩盖下载或校验错误。 */ }
    signal?.throwIfAborted()
    throw error
  }
}

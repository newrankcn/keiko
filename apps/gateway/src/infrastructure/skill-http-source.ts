import crypto from 'node:crypto'
import dns from 'node:dns/promises'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { keikoFetch } from '@keiko/protocol/http'
import { SKILL_UPLOAD_LIMITS, type SkillLockSourceType } from '@keiko/protocol'
import { MAX_ENTRY_BYTES, SKILL_NAME_PATTERN } from './agent-skill-store.js'
import { detectSkillPayloadKind, unpackSkillPayloadToDirectory } from './skill-archive.js'

const MAX_REDIRECTS = 5
const CONNECT_TIMEOUT_MS = 30_000
const TOTAL_TIMEOUT_MS = 120_000
const MAX_WELL_KNOWN_SKILLS = 64

export interface ResolvedHttpSkillSource {
  sourceType: SkillLockSourceType
  sourceLabel: string
  sourceUrl: string
  ref?: string
  /** 仅扫描归档内指定子路径（例如 GitHub /tree/<ref>/<subpath>）。 */
  scanSubpath?: string
}

function downloadError(message: string, code = 'SKILL_DOWNLOAD_FAILED'): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/**
 * 解析并下载公网 HTTP(S) 技能来源至暂存目录。
 * 支持 GitHub/GitLab 仓库地址、直链归档（.zip/.tar.gz/.tgz）、直链 SKILL.md 与 .well-known 发现协议；
 * 严格执行公网 IP 校验（阻断回环/私有/链路本地地址，防止 SSRF），并在每次重定向后复检。
 */
export async function stageSkillFromHttpUrl(
  rawUrl: string,
  stageDirectory: string,
  signal?: AbortSignal,
): Promise<ResolvedHttpSkillSource> {
  const inputUrl = parseAndValidatePublicHttpUrl(rawUrl)

  // 1. GitHub 仓库/目录/文件 URL（无需宿主机安装 git）
  const github = parseGitHubUrl(inputUrl)
  if (github) {
    if (github.kind === 'raw-skill-md') {
      const downloaded = await fetchPublicBytes(github.downloadUrl, MAX_ENTRY_BYTES, signal)
      await unpackSkillPayloadToDirectory('SKILL.md', downloaded.bytes, stageDirectory, { kind: 'skill-md', signal })
      return {
        sourceType: 'github',
        sourceLabel: github.label,
        sourceUrl: inputUrl.href,
        ref: github.ref,
      }
    }
    const downloaded = await fetchPublicBytes(github.downloadUrl, SKILL_UPLOAD_LIMITS.maxUploadBytes, signal)
    await unpackSkillPayloadToDirectory(`${github.repo}.tar.gz`, downloaded.bytes, stageDirectory, { kind: 'tar.gz', signal })
    return {
      sourceType: 'github',
      sourceLabel: github.label,
      sourceUrl: inputUrl.href,
      ...(github.ref ? { ref: github.ref } : {}),
      ...(github.subpath ? { scanSubpath: github.subpath } : {}),
    }
  }

  // 2. GitLab 仓库/目录/文件 URL
  const gitlab = parseGitLabUrl(inputUrl)
  if (gitlab) {
    if (gitlab.kind === 'raw-skill-md') {
      const downloaded = await fetchPublicBytes(gitlab.downloadUrl, MAX_ENTRY_BYTES, signal)
      await unpackSkillPayloadToDirectory('SKILL.md', downloaded.bytes, stageDirectory, { kind: 'skill-md', signal })
      return {
        sourceType: 'gitlab',
        sourceLabel: gitlab.label,
        sourceUrl: inputUrl.href,
        ref: gitlab.ref,
      }
    }
    const downloaded = await fetchPublicBytes(gitlab.downloadUrl, SKILL_UPLOAD_LIMITS.maxUploadBytes, signal)
    await unpackSkillPayloadToDirectory(`${gitlab.project}.tar.gz`, downloaded.bytes, stageDirectory, { kind: 'tar.gz', signal })
    return {
      sourceType: 'gitlab',
      sourceLabel: gitlab.label,
      sourceUrl: inputUrl.href,
      ...(gitlab.ref ? { ref: gitlab.ref } : {}),
      ...(gitlab.subpath ? { scanSubpath: gitlab.subpath } : {}),
    }
  }

  // 3. 明确后缀直链（.zip / .tar.gz / .tgz / SKILL.md）
  const pathLower = inputUrl.pathname.toLowerCase()
  if (pathLower.endsWith('/skill.md')) {
    const downloaded = await fetchPublicBytes(inputUrl.href, MAX_ENTRY_BYTES, signal)
    await unpackSkillPayloadToDirectory('SKILL.md', downloaded.bytes, stageDirectory, { kind: 'skill-md', signal })
    return {
      sourceType: 'skill-md',
      sourceLabel: inputUrl.href,
      sourceUrl: inputUrl.href,
    }
  }
  if (pathLower.endsWith('.zip') || pathLower.endsWith('.tar.gz') || pathLower.endsWith('.tgz')) {
    const downloaded = await fetchPublicBytes(inputUrl.href, SKILL_UPLOAD_LIMITS.maxUploadBytes, signal)
    const fileName = path.posix.basename(inputUrl.pathname) || 'skill.zip'
    await unpackSkillPayloadToDirectory(fileName, downloaded.bytes, stageDirectory, { signal })
    return {
      sourceType: 'http',
      sourceLabel: inputUrl.href,
      sourceUrl: inputUrl.href,
    }
  }

  // 4. 通用 URL：探测直接返回的归档 / SKILL.md / Discovery JSON，或回退 .well-known 规范发现
  if (pathLower.endsWith('/.well-known/agent-skills/index.json') || pathLower.endsWith('/.well-known/skills/index.json')) {
    const downloaded = await fetchPublicBytes(inputUrl.href, 2 * 1024 * 1024, signal)
    await stageWellKnownIndex(inputUrl, downloaded.bytes, stageDirectory, signal)
    return {
      sourceType: 'well-known',
      sourceLabel: inputUrl.href,
      sourceUrl: inputUrl.href,
    }
  }

  const probe = await fetchPublicBytes(inputUrl.href, SKILL_UPLOAD_LIMITS.maxUploadBytes, signal, { allowHttpError: true })
  if (probe.ok) {
    const contentType = probe.contentType.toLowerCase()
    const magicKind = detectSkillPayloadKind('', probe.bytes)
    if (magicKind === 'zip' || magicKind === 'tar.gz') {
      await unpackSkillPayloadToDirectory(magicKind === 'zip' ? 'skill.zip' : 'skill.tar.gz', probe.bytes, stageDirectory, { kind: magicKind, signal })
      return { sourceType: 'http', sourceLabel: inputUrl.href, sourceUrl: inputUrl.href }
    }
    if (contentType.includes('application/json') && looksLikeWellKnownIndex(probe.bytes)) {
      await stageWellKnownIndex(new URL(probe.finalUrl), probe.bytes, stageDirectory, signal)
      return { sourceType: 'well-known', sourceLabel: inputUrl.href, sourceUrl: inputUrl.href }
    }
    if ((contentType.includes('text/markdown') || contentType.includes('text/plain')) && looksLikeSkillFrontmatter(probe.bytes)) {
      await unpackSkillPayloadToDirectory('SKILL.md', probe.bytes, stageDirectory, { kind: 'skill-md', signal })
      return { sourceType: 'skill-md', sourceLabel: inputUrl.href, sourceUrl: inputUrl.href }
    }
  }

  // 按 Agent Skills Discovery 规范探测 v0.2.0 与 v0.1.0 发现清单
  const basePath = inputUrl.pathname.endsWith('/') ? inputUrl.pathname : `${inputUrl.pathname}/`
  const discoveryCandidates = [
    new URL(`${basePath}.well-known/agent-skills/index.json`, inputUrl.origin),
    new URL(`${basePath}.well-known/skills/index.json`, inputUrl.origin),
    ...(basePath !== '/'
      ? [
          new URL('/.well-known/agent-skills/index.json', inputUrl.origin),
          new URL('/.well-known/skills/index.json', inputUrl.origin),
        ]
      : []),
  ]

  for (const candidate of discoveryCandidates) {
    const discovered = await fetchPublicBytes(candidate.href, 2 * 1024 * 1024, signal, { allowHttpError: true })
    if (discovered.ok && looksLikeWellKnownIndex(discovered.bytes)) {
      await stageWellKnownIndex(new URL(discovered.finalUrl), discovered.bytes, stageDirectory, signal)
      return {
        sourceType: 'well-known',
        sourceLabel: candidate.href,
        sourceUrl: inputUrl.href,
      }
    }
  }

  throw downloadError('无法从该 URL 识别有效的 SKILL.md、压缩包、GitHub/GitLab 仓库或 .well-known 技能清单')
}

interface WellKnownSkillEntry {
  name?: unknown
  type?: unknown
  url?: unknown
  digest?: unknown
  files?: unknown
}

async function stageWellKnownIndex(
  indexUrl: URL,
  indexBytes: Buffer,
  stageDirectory: string,
  signal?: AbortSignal,
): Promise<void> {
  let parsed: { skills?: unknown }
  try {
    parsed = JSON.parse(indexBytes.toString('utf8')) as { skills?: unknown }
  } catch {
    throw downloadError('技能发现清单不是有效的 JSON 格式')
  }
  if (!Array.isArray(parsed.skills) || parsed.skills.length === 0) {
    throw downloadError('技能发现清单未包含任何可用技能')
  }
  if (parsed.skills.length > MAX_WELL_KNOWN_SKILLS) {
    throw downloadError(`技能发现清单条目过多（上限 ${MAX_WELL_KNOWN_SKILLS} 项）`, 'SKILL_CATALOG_TOO_LARGE')
  }

  await fs.mkdir(stageDirectory, { recursive: true, mode: 0o700 })
  let stagedCount = 0
  for (const raw of parsed.skills as WellKnownSkillEntry[]) {
    signal?.throwIfAborted()
    if (!raw || typeof raw !== 'object') continue
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!name || !SKILL_NAME_PATTERN.test(name)) continue
    const skillDir = path.join(stageDirectory, name)

    // v0.2.0 格式：{ name, type: 'skill-md' | 'archive', url, digest? }
    if (typeof raw.url === 'string' && raw.url.trim()) {
      const targetUrl = new URL(raw.url, indexUrl)
      const isArchive = raw.type === 'archive' || /\.(?:zip|tar\.gz|tgz)$/i.test(targetUrl.pathname)
      const downloaded = await fetchPublicBytes(
        targetUrl.href,
        isArchive ? SKILL_UPLOAD_LIMITS.maxUploadBytes : MAX_ENTRY_BYTES,
        signal,
      )
      verifyOptionalDigest(downloaded.bytes, raw.digest, name)
      if (isArchive) {
        await unpackSkillPayloadToDirectory(path.posix.basename(targetUrl.pathname) || `${name}.tgz`, downloaded.bytes, skillDir, { signal })
      } else {
        await unpackSkillPayloadToDirectory('SKILL.md', downloaded.bytes, skillDir, { kind: 'skill-md', signal })
      }
      stagedCount += 1
      continue
    }

    // 兼容 v0.1.0 格式：{ name, files: ['SKILL.md', 'references/...'] }
    if (Array.isArray(raw.files) && raw.files.every((item) => typeof item === 'string')) {
      const baseDirUrl = new URL(`${name}/`, indexUrl)
      await fs.mkdir(skillDir, { recursive: true, mode: 0o700 })
      for (const relFile of raw.files as string[]) {
        const clean = relFile.replace(/^\/+/, '')
        if (!clean || clean.includes('..') || clean.includes('\\')) {
          throw downloadError(`技能发现清单包含非法文件路径：${relFile}`, 'SKILL_ARCHIVE_INVALID')
        }
        const fileUrl = new URL(clean, baseDirUrl)
        const downloaded = await fetchPublicBytes(fileUrl.href, SKILL_UPLOAD_LIMITS.maxUploadBytes, signal)
        const destFile = path.join(skillDir, ...clean.split('/'))
        await fs.mkdir(path.dirname(destFile), { recursive: true, mode: 0o700 })
        await fs.writeFile(destFile, downloaded.bytes, { mode: 0o600, flag: 'wx' })
      }
      stagedCount += 1
    }
  }

  if (stagedCount === 0) {
    throw downloadError('技能发现清单中没有可安装的合法技能条目')
  }
}

function verifyOptionalDigest(bytes: Buffer, digest: unknown, skillName: string): void {
  if (digest === undefined || digest === null) return
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(digest.trim())) {
    throw downloadError(`技能 ${skillName} 的 digest 格式无效`, 'SKILL_INVALID')
  }
  const expected = digest.trim().slice('sha256:'.length).toLowerCase()
  const actual = crypto.createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw downloadError(`技能 ${skillName} 内容 SHA-256 摘要校验失败`, 'SKILL_DOWNLOAD_FAILED')
  }
}

function looksLikeWellKnownIndex(bytes: Buffer): boolean {
  try {
    const data = JSON.parse(bytes.toString('utf8')) as { skills?: unknown }
    return Boolean(data && typeof data === 'object' && Array.isArray(data.skills))
  } catch {
    return false
  }
}

function looksLikeSkillFrontmatter(bytes: Buffer): boolean {
  const head = bytes.subarray(0, Math.min(bytes.length, 256)).toString('utf8').replace(/^\ufeff/, '').trimStart()
  return head.startsWith('---')
}

function parseGitHubUrl(url: URL): (
  | { kind: 'tarball'; label: string; repo: string; downloadUrl: string; ref?: string; subpath?: string }
  | { kind: 'raw-skill-md'; label: string; downloadUrl: string; ref: string }
) | null {
  if (url.hostname.toLowerCase() !== 'github.com') return null
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length < 2) return null
  const owner = parts[0]!
  const repo = parts[1]!.replace(/\.git$/i, '')
  if (!owner || !repo) return null
  // 归档直链（如 /archive/refs/heads/main.zip）交由直链分支处理
  if (parts[2] === 'archive' || parts[2] === 'releases') return null

  if (parts.length === 2) {
    return {
      kind: 'tarball',
      label: `${owner}/${repo}`,
      repo,
      downloadUrl: `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/HEAD`,
    }
  }
  if (parts[2] === 'tree' && parts.length >= 4) {
    const ref = parts[3]!
    const subpath = parts.slice(4).join('/') || undefined
    return {
      kind: 'tarball',
      label: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}@${ref}`,
      repo,
      ref,
      subpath,
      downloadUrl: `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${encodeURIComponent(ref)}`,
    }
  }
  if (parts[2] === 'blob' && parts.length >= 5 && parts[parts.length - 1]!.toLowerCase() === 'skill.md') {
    const ref = parts[3]!
    const filePath = parts.slice(4).join('/')
    return {
      kind: 'raw-skill-md',
      label: `${owner}/${repo}/${filePath}`,
      ref,
      downloadUrl: `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${parts.slice(4).map(encodeURIComponent).join('/')}`,
    }
  }
  return null
}

function parseGitLabUrl(url: URL): (
  | { kind: 'tarball'; label: string; project: string; downloadUrl: string; ref?: string; subpath?: string }
  | { kind: 'raw-skill-md'; label: string; downloadUrl: string; ref: string }
) | null {
  const parts = url.pathname.split('/').filter(Boolean)
  const dashIndex = parts.indexOf('-')
  if (dashIndex >= 2) {
    const projectParts = parts.slice(0, dashIndex)
    const project = projectParts[projectParts.length - 1]!
    const action = parts[dashIndex + 1]
    if (action === 'tree' && parts.length >= dashIndex + 3) {
      const ref = parts[dashIndex + 2]!
      const subpath = parts.slice(dashIndex + 3).join('/') || undefined
      const projectPath = projectParts.map(encodeURIComponent).join('/')
      return {
        kind: 'tarball',
        label: `${projectParts.join('/')}@${ref}`,
        project,
        ref,
        subpath,
        downloadUrl: `${url.origin}/${projectPath}/-/archive/${encodeURIComponent(ref)}/${encodeURIComponent(project)}-${encodeURIComponent(ref)}.tar.gz`,
      }
    }
    if (action === 'blob' && parts.length >= dashIndex + 4 && parts[parts.length - 1]!.toLowerCase() === 'skill.md') {
      const ref = parts[dashIndex + 2]!
      const fileParts = parts.slice(dashIndex + 3)
      const projectPath = projectParts.map(encodeURIComponent).join('/')
      return {
        kind: 'raw-skill-md',
        label: `${projectParts.join('/')}/${fileParts.join('/')}`,
        ref,
        downloadUrl: `${url.origin}/${projectPath}/-/raw/${encodeURIComponent(ref)}/${fileParts.map(encodeURIComponent).join('/')}`,
      }
    }
    return null
  }
  if (url.hostname.toLowerCase() === 'gitlab.com' && parts.length >= 2) {
    const projectParts = parts.map((segment, index) => (index === parts.length - 1 ? segment.replace(/\.git$/i, '') : segment))
    const project = projectParts[projectParts.length - 1]!
    const projectPath = projectParts.map(encodeURIComponent).join('/')
    return {
      kind: 'tarball',
      label: projectParts.join('/'),
      project,
      downloadUrl: `${url.origin}/${projectPath}/-/archive/HEAD/${encodeURIComponent(project)}-HEAD.tar.gz`,
    }
  }
  return null
}

/** 校验 URL 语法、协议与禁止内嵌凭据。 */
function parseAndValidatePublicHttpUrl(raw: string): URL {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) {
    throw downloadError('请输入有效的 HTTP(S) 地址', 'INVALID_ARGUMENTS')
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw downloadError('URL 格式不合法', 'INVALID_ARGUMENTS')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw downloadError('仅支持 http:// 或 https:// 地址', 'INVALID_ARGUMENTS')
  }
  if (url.username || url.password) {
    throw downloadError('URL 不允许内嵌用户名或密码凭据', 'INVALID_ARGUMENTS')
  }
  if (!url.hostname) {
    throw downloadError('URL 缺少有效主机名', 'INVALID_ARGUMENTS')
  }
  return url
}

/** 解析主机 DNS 并拦截所有非公网 IP（回环、私有、链路本地、保留与未指定网段），防止 SSRF。 */
async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw downloadError(`禁止访问非公网地址：${host}`)
  }
  const ipKind = net.isIP(host)
  if (ipKind !== 0) {
    if (!isPublicIpAddress(host)) throw downloadError(`禁止访问非公网 IP 地址：${host}`)
    return
  }
  let records: Array<{ address: string }>
  try {
    records = await dns.lookup(host, { all: true, verbatim: true })
  } catch {
    throw downloadError(`无法解析主机域名：${host}`)
  }
  if (!records.length) throw downloadError(`主机域名未解析到有效地址：${host}`)
  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw downloadError(`目标主机解析到非公网地址，已按安全策略拦截：${host}`)
    }
  }
}

/** 判断 IPv4 / IPv6 地址是否属于公网单播地址。 */
function isPublicIpAddress(ip: string): boolean {
  const kind = net.isIP(ip)
  if (kind === 4) return isPublicIpv4(ip)
  if (kind === 6) return isPublicIpv6(ip)
  return false
}

function isPublicIpv4(ip: string): boolean {
  const octets = ip.split('.').map(Number)
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b, c] = octets as [number, number, number, number]
  if (a === 0) return false // 0.0.0.0/8
  if (a === 10) return false // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false // 192.0.2.0/24
  if (a === 192 && b === 168) return false // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false // 203.0.113.0/24
  if (a >= 224) return false // multicast & reserved
  return true
}

function isPublicIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase()
  // IPv4-mapped IPv6（如 ::ffff:127.0.0.1 或 ::ffff:7f00:1）
  const v4Suffix = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (v4Suffix) return isPublicIpv4(v4Suffix[1]!)
  const expanded = expandIpv6(normalized)
  if (!expanded) return false
  if (expanded.every((group) => group === 0)) return false // ::
  if (expanded.slice(0, 7).every((group) => group === 0) && expanded[7] === 1) return false // ::1
  if (expanded.slice(0, 5).every((group) => group === 0) && expanded[5] === 0xffff) {
    const a = (expanded[6]! >> 8) & 0xff
    const b = expanded[6]! & 0xff
    const c = (expanded[7]! >> 8) & 0xff
    const d = expanded[7]! & 0xff
    return isPublicIpv4(`${a}.${b}.${c}.${d}`)
  }
  const first = expanded[0]!
  if ((first & 0xfe00) === 0xfc00) return false // fc00::/7 (ULA)
  if ((first & 0xffc0) === 0xfe80) return false // fe80::/10 (link-local)
  if ((first & 0xff00) === 0xff00) return false // ff00::/8 (multicast)
  if (first === 0x2001 && expanded[1] === 0x0db8) return false // 2001:db8::/32 (doc)
  return true
}

function expandIpv6(address: string): number[] | null {
  const withoutZone = address.split('%')[0]!
  const parts = withoutZone.split('::')
  if (parts.length > 2) return null
  const left = parts[0] ? parts[0].split(':') : []
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : []
  if (parts.length === 1 && left.length !== 8) return null
  const missing = 8 - left.length - right.length
  if (missing < 0) return null
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8) return null
  const values = groups.map((group) => (/^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN))
  return values.some((value) => Number.isNaN(value)) ? null : values
}

/** 带公网复检、重定向控制、超时与流式字节上限的远程下载器。 */
async function fetchPublicBytes(
  address: string,
  maxBytes: number,
  interrupted?: AbortSignal,
  options: { allowHttpError?: boolean } = {},
): Promise<{ ok: boolean; status: number; bytes: Buffer; contentType: string; finalUrl: string }> {
  let url = parseAndValidatePublicHttpUrl(address)
  const totalTimeout = AbortSignal.timeout(TOTAL_TIMEOUT_MS)
  const baseSignal = interrupted ? AbortSignal.any([totalTimeout, interrupted]) : totalTimeout

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    await assertPublicHost(url)
    const connectController = new AbortController()
    const connectTimer = setTimeout(() => connectController.abort(downloadError('远程服务器连接超时')), CONNECT_TIMEOUT_MS)
    const requestSignal = AbortSignal.any([baseSignal, connectController.signal])

    let response: Response
    try {
      response = await keikoFetch(url, {
        redirect: 'manual',
        signal: requestSignal,
        headers: { Accept: 'application/zip, application/gzip, application/json, text/markdown, text/plain, */*' },
      })
      clearTimeout(connectTimer)
    } catch (error) {
      clearTimeout(connectTimer)
      interrupted?.throwIfAborted()
      const message = error instanceof Error ? error.message : '网络请求失败'
      throw downloadError(`远程地址请求失败：${message}`)
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) throw downloadError('远程服务器返回了缺少 Location 的重定向响应')
      if (redirect === MAX_REDIRECTS) throw downloadError('远程地址重定向次数过多')
      url = parseAndValidatePublicHttpUrl(new URL(location, url).href)
      continue
    }

    if (!response.ok) {
      await response.body?.cancel()
      if (options.allowHttpError) {
        return { ok: false, status: response.status, bytes: Buffer.alloc(0), contentType: '', finalUrl: url.href }
      }
      throw downloadError(`远程地址返回 HTTP ${response.status}`)
    }

    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel()
      throw downloadError(`远程文件大小超过限制（上限 ${Math.floor(maxBytes / (1024 * 1024))} MiB）`, 'SKILL_CATALOG_TOO_LARGE')
    }

    const chunks: Buffer[] = []
    let received = 0
    if (response.body) {
      const reader = response.body.getReader()
      try {
        for (;;) {
          baseSignal.throwIfAborted()
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          received += value.byteLength
          if (received > maxBytes) {
            await reader.cancel()
            throw downloadError(`远程文件大小超过限制（上限 ${Math.floor(maxBytes / (1024 * 1024))} MiB）`, 'SKILL_CATALOG_TOO_LARGE')
          }
          chunks.push(Buffer.from(value))
        }
      } finally {
        reader.releaseLock()
      }
    }

    return {
      ok: true,
      status: response.status,
      bytes: Buffer.concat(chunks),
      contentType: response.headers.get('content-type') ?? '',
      finalUrl: url.href,
    }
  }

  throw downloadError('远程地址重定向次数过多')
}

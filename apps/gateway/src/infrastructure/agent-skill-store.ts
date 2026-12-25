import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseSkillFrontmatter } from '@keiko/pi-runtime'
import type {
  SkillCatalogPort,
  SkillCatalogSnapshot,
  SkillDiagnostic,
  SkillDiscoveryContext,
  SkillListResponse,
  SkillResourceDescription,
  SkillSnapshotEntry,
  SkillSource,
} from '@keiko/protocol'
import { SKILL_RULES_VERSION, SKILL_NAME_PATTERN } from '@keiko/protocol'

export const MAX_SCAN_ENTRIES = 8192
export const MAX_SCAN_DEPTH = 8
export const MAX_CANDIDATES = 512
export const MAX_CATALOG_ENTRIES = 128
export const MAX_ENTRY_BYTES = 64 * 1024
export const MAX_BUNDLE_FILES = 1024
export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024
export const MAX_RESOURCE_BYTES = 8 * 1024 * 1024
const MAX_RUN_BUNDLE_BYTES = 128 * 1024 * 1024
export { SKILL_NAME_PATTERN }
const NAME_PATTERN = SKILL_NAME_PATTERN

export interface SkillPackageFile {
  relativePath: string
  bytes: Buffer
  mode: number
}

type BundleFile = SkillPackageFile

/** 返回安装包内置 Skill 根目录（解析真实路径，包内仍遵循无符号链接约束）。 */
export function resolveBuiltinSkillsRoot(): string {
  return path.join(fsSync.realpathSync(fileURLToPath(new URL('../../', import.meta.url))), 'skills')
}

interface Candidate {
  source: SkillSource
  packageRoot: string
  name?: string
  description?: string
  explicitOnly: boolean
  files: BundleFile[]
  diagnostics: SkillDiagnostic[]
  occupied: boolean
}

interface SourceResult {
  source: SkillSource
  candidates: Candidate[]
  diagnostics: SkillDiagnostic[]
}

interface AgentSkillStoreOptions {
  dataRoot: string
  gatewayHome?: string
  agentRoot?: string
  userHome?: string
}

/**
 * Gateway 宿主 Skill 目录与不可变 Bundle 管理器。
 * 只读取固定来源，不跟随符号链接，也不把源路径写入 Run 快照。
 */
export class AgentSkillStore implements SkillCatalogPort {
  private readonly bundleRoot: string
  private readonly dataRoot: string
  private readonly userHome: string

  constructor(options: AgentSkillStoreOptions) {
    this.dataRoot = canonicalizeHostPath(options.dataRoot)
    this.bundleRoot = path.join(this.dataRoot, 'data', 'skill-bundles')
    this.userHome = canonicalizeHostPath(options.userHome ?? options.gatewayHome ?? os.homedir())
  }

  async list(context: SkillDiscoveryContext): Promise<SkillListResponse> {
    const result = await this.discover(context)
    const merged = mergeCandidates(result)
    const skills = merged.entries.map(toSummary)
    return {
      agentId: context.agentId,
      directorySelection: 'agent',
      skills,
      diagnostics: [...result.flatMap((item) => item.diagnostics), ...merged.diagnostics],
    }
  }

  emptySnapshot(): SkillCatalogSnapshot {
    const entries: SkillSnapshotEntry[] = []
    return {
      version: 1,
      rulesVersion: SKILL_RULES_VERSION,
      catalogDigest: digestJson({ rulesVersion: SKILL_RULES_VERSION, entries }),
      entries,
      diagnostics: [],
    }
  }

  async prepare(
    context: SkillDiscoveryContext,
    options: { requestedSkills?: readonly string[]; deadline?: string; signal?: AbortSignal } = {},
  ): Promise<SkillCatalogSnapshot> {
    const sources = await this.discover(context, options)
    const merged = mergeCandidates(sources)
    const diagnostics = [...sources.flatMap((result) => result.diagnostics), ...merged.diagnostics]
    if (merged.entries.length > MAX_CATALOG_ENTRIES) {
      throw skillError('SKILL_CATALOG_TOO_LARGE', 'Skill catalog exceeds the maximum number of entries', diagnostics)
    }

    const requestedSkills = [...new Set(options.requestedSkills)]
    for (const requested of requestedSkills) {
      const candidate = merged.byName.get(requested)
      if (!candidate) {
        const occupied = merged.invalidByName.get(requested)
        throw skillError(
          occupied ? occupied.diagnostics[0]?.code ?? 'SKILL_INVALID' : 'SKILL_NOT_FOUND',
          `Skill is not available: ${requested}`,
          diagnostics,
        )
      }
    }

    await this.ensureBundleRoot(options.signal, options.deadline)
    const entries: SkillSnapshotEntry[] = []
    const seenBundles = new Set<string>()
    let totalBytes = 0
    for (const candidate of merged.entries) {
      checkAbort(options.signal, options.deadline)
      const bundleId = bundleIdFor(candidate.files, candidate.explicitOnly)
      const currentFiles = await collectPackageFiles(candidate.packageRoot, options.signal, options.deadline)
      if (bundleIdFor(currentFiles, candidate.explicitOnly) !== bundleId) {
        throw skillError('SKILL_SOURCE_CHANGED', 'Skill source changed before the Bundle was published', diagnostics)
      }
      if (!seenBundles.has(bundleId)) {
        totalBytes += candidate.files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
        seenBundles.add(bundleId)
      }
      if (totalBytes > MAX_RUN_BUNDLE_BYTES) {
        throw skillError('SKILL_CATALOG_TOO_LARGE', 'Skill bundles exceed the maximum total size', diagnostics)
      }
      await this.publishBundle(bundleId, candidate.files, options.signal, options.deadline)
      entries.push({
        name: candidate.name!,
        description: candidate.description!,
        source: candidate.source,
        bundleId,
        entry: 'SKILL.md',
        explicitOnly: candidate.explicitOnly,
      })
    }

    const sortedEntries = entries.sort((a, b) => a.name.localeCompare(b.name))
    const catalogDigest = digestJson({
      rulesVersion: SKILL_RULES_VERSION,
      entries: sortedEntries,
    })
    return {
      version: 1,
      rulesVersion: SKILL_RULES_VERSION,
      catalogDigest,
      entries: sortedEntries,
      diagnostics,
      ...(requestedSkills.length ? { requestedSkills } : {}),
    }
  }

  async resolve(snapshot: SkillCatalogSnapshot): Promise<readonly SkillResourceDescription[]> {
    if (snapshot.version !== 1 || snapshot.rulesVersion !== SKILL_RULES_VERSION) {
      throw skillError('RUN_DEPENDENCY_CHANGED', 'Skill rules version is not supported')
    }
    if (snapshot.catalogDigest !== digestJson({ rulesVersion: snapshot.rulesVersion, entries: snapshot.entries })) {
      throw skillError('RUN_DEPENDENCY_CHANGED', 'Skill catalog digest changed')
    }
    const descriptions: SkillResourceDescription[] = []
    for (const bundleId of [...new Set(snapshot.entries.map((entry) => entry.bundleId))]) {
      descriptions.push(await this.verifyBundle(bundleId))
    }
    return descriptions
  }

  async readEntry(snapshot: SkillCatalogSnapshot, name: string): Promise<{
    name: string
    source: SkillSource
    bundleId: string
    root: string
    content: string
  }> {
    const entry = snapshot.entries.find((candidate) => candidate.name === name)
    if (!entry) throw skillError('SKILL_NOT_FOUND', `Skill is not available: ${name}`)
    const bundle = await this.verifyBundle(entry.bundleId)
    const manifestFile = bundle.files.find((file) => file.path === 'SKILL.md')
    if (!manifestFile) throw skillError('RUN_DEPENDENCY_CHANGED', `Skill entry is missing: ${name}`)
    const bytes = await readAndVerify(path.join(bundle.root, manifestFile.path), manifestFile.size, manifestFile.sha256)
    return {
      name: entry.name,
      source: entry.source,
      bundleId: entry.bundleId,
      root: bundle.root,
      content: decodeUtf8(bytes, `Bundle ${entry.bundleId}/SKILL.md`),
    }
  }

  isPublishedBundlePath(target: string): boolean {
    const resolved = path.resolve(target)
    let normalized = resolved
    try {
      normalized = fsSync.realpathSync(resolved)
    } catch {
      let ancestor = path.dirname(resolved)
      while (!fsSync.existsSync(ancestor)) {
        const parent = path.dirname(ancestor)
        if (parent === ancestor) break
        ancestor = parent
      }
      try {
        normalized = path.join(fsSync.realpathSync(ancestor), path.relative(ancestor, resolved))
      } catch {
        normalized = resolved
      }
    }
    const root = path.resolve(this.bundleRoot)
    return normalized === root || normalized.startsWith(`${root}${path.sep}`)
  }

  private async discover(
    context: SkillDiscoveryContext,
    options: { deadline?: string; signal?: AbortSignal } = {},
  ): Promise<SourceResult[]> {
    const roots: Array<{ source: SkillSource; root: string }> = [
      { source: 'agent', root: path.join(this.dataRoot, 'agents', context.agentId, 'skills') },
    ]
    if (context.workingDirectory !== null) {
      roots.push({ source: 'workspace', root: path.join(canonicalizeHostPath(context.workingDirectory), '.agents', 'skills') })
    }
    roots.push({ source: 'user', root: path.join(this.userHome, '.agents', 'skills') })
    // 安装包资源作为最低优先级来源；先规范化安装路径，包内仍沿用符号链接拒绝规则。
    roots.push({ source: 'builtin', root: resolveBuiltinSkillsRoot() })

    const results: SourceResult[] = []
    const seenRoots = new Set<string>()
    for (const root of roots) {
      checkAbort(options.signal, options.deadline)
      const normalized = path.resolve(root.root)
      if (seenRoots.has(normalized)) continue
      seenRoots.add(normalized)
      results.push(await this.discoverSource(root.source, normalized, options))
    }
    return results
  }

  private async discoverSource(
    source: SkillSource,
    root: string,
    options: { deadline?: string; signal?: AbortSignal },
  ): Promise<SourceResult> {
    const diagnostics: SkillDiagnostic[] = []
    let rootStat: fsSync.Stats
    try {
      await assertNoSymlinkPath(root)
      rootStat = await fs.lstat(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { source, candidates: [], diagnostics }
      }
      diagnostics.push({ code: 'SKILL_SOURCE_UNAVAILABLE', source, message: 'Skill source is unavailable' })
      return { source, candidates: [], diagnostics }
    }
    if (!rootStat.isDirectory()) {
      diagnostics.push({ code: 'SKILL_SOURCE_UNAVAILABLE', source, message: 'Skill source is not a directory' })
      return { source, candidates: [], diagnostics }
    }

    const candidateRoots: string[] = []
    const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }]
    let scannedEntries = 0
    try {
      while (queue.length > 0) {
        checkAbort(options.signal, options.deadline)
        const current = queue.shift()!
        const entries = (await fs.readdir(current.directory, { withFileTypes: true }))
          .sort((a, b) => a.name.localeCompare(b.name))
        scannedEntries += entries.length
        if (scannedEntries > MAX_SCAN_ENTRIES) {
          throw skillError('SKILL_CATALOG_TOO_LARGE', 'Skill source contains too many directory entries')
        }
        const hasEntry = entries.some((entry) => entry.name === 'SKILL.md')
        if (hasEntry) {
          candidateRoots.push(current.directory)
          if (candidateRoots.length > MAX_CANDIDATES) {
            throw skillError('SKILL_CATALOG_TOO_LARGE', 'Skill source contains too many candidates')
          }
          continue
        }
        if (current.depth >= MAX_SCAN_DEPTH) {
          if (entries.some((entry) => !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.isDirectory())) {
            throw skillError('SKILL_CATALOG_TOO_LARGE', 'Skill source exceeds the maximum discovery depth')
          }
          continue
        }
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || !entry.isDirectory()) continue
          await assertNoSymlinkPath(path.join(current.directory, entry.name))
          queue.push({ directory: path.join(current.directory, entry.name), depth: current.depth + 1 })
        }
      }
    } catch (error) {
      if (isSkillError(error) && error.code === 'SKILL_CATALOG_TOO_LARGE') throw error
      diagnostics.push({ code: 'SKILL_SOURCE_UNAVAILABLE', source, message: 'Skill source could not be scanned completely' })
      return { source, candidates: [], diagnostics }
    }

    const candidates: Candidate[] = []
    for (const packageRoot of candidateRoots.sort()) {
      try {
        candidates.push(await this.readCandidate(source, packageRoot, options))
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'SKILL_INVALID'
        const name = (error as { skillName?: string }).skillName
        candidates.push({
          source,
          packageRoot,
          name,
          explicitOnly: false,
          files: [],
          diagnostics: [{ code, source, ...(name ? { name } : {}), message: 'Skill package is invalid' }],
          occupied: Boolean(name),
        })
      }
    }
    diagnostics.push(...candidates.flatMap((candidate) => candidate.diagnostics))
    return { source, candidates, diagnostics }
  }

  private async readCandidate(
    source: SkillSource,
    packageRoot: string,
    options: { deadline?: string; signal?: AbortSignal },
  ): Promise<Candidate> {
    checkAbort(options.signal, options.deadline)
    const files = await collectPackageFiles(packageRoot, options.signal, options.deadline)
    const entry = files.find((file) => file.relativePath === 'SKILL.md')
    if (!entry) throw skillError('SKILL_INVALID', 'SKILL.md is missing')
    if (entry.bytes.byteLength > MAX_ENTRY_BYTES) throw skillError('SKILL_INVALID', 'SKILL.md is too large')
    const parsed = parseSkillDocument(entry.bytes)
    if (parsed.name.length > 64 || !NAME_PATTERN.test(parsed.name)) {
      const error = skillError('SKILL_INVALID', 'Skill name is invalid') as Error & { skillName?: string }
      error.skillName = parsed.name
      throw error
    }
    if (!parsed.description || parsed.description.length > 1024) {
      const error = skillError('SKILL_INVALID', 'Skill description is invalid') as Error & { skillName?: string }
      error.skillName = parsed.name
      throw error
    }
    if (files.length > MAX_BUNDLE_FILES || files.reduce((sum, file) => sum + file.bytes.byteLength, 0) > MAX_BUNDLE_BYTES) {
      const error = skillError('SKILL_INVALID', 'Skill bundle is too large') as Error & { skillName?: string }
      error.skillName = parsed.name
      throw error
    }
    const diagnostics: SkillDiagnostic[] = []
    if (parsed.allowedTools !== undefined) {
      diagnostics.push({ code: 'SKILL_ALLOWED_TOOLS_IGNORED', source, name: parsed.name, message: 'allowed-tools does not affect Keiko authorization' })
    }
    return {
      source,
      packageRoot,
      name: parsed.name,
      description: parsed.description,
      explicitOnly: parsed.explicitOnly,
      files,
      diagnostics,
      occupied: true,
    }
  }

  private async ensureBundleRoot(signal?: AbortSignal, deadline?: string): Promise<void> {
    checkAbort(signal, deadline)
    await fs.mkdir(this.bundleRoot, { recursive: true, mode: 0o700 })
    await assertNoSymlinkPath(this.bundleRoot)
  }

  /** 原子发布不可变 Bundle；并发发布相同摘要时核验先完成的目录后复用。 */
  private async publishBundle(bundleId: string, files: readonly BundleFile[], signal?: AbortSignal, deadline?: string): Promise<void> {
    const target = path.join(this.bundleRoot, bundleId)
    try {
      await fs.lstat(target)
      await this.verifyBundle(bundleId)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    checkAbort(signal, deadline)
    const temp = path.join(this.bundleRoot, `.tmp-${crypto.randomUUID()}`)
    await fs.mkdir(temp, { recursive: true, mode: 0o700 })
    try {
      for (const file of files) {
        checkAbort(signal, deadline)
        const destination = path.join(temp, ...file.relativePath.split('/'))
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
        await fs.writeFile(destination, file.bytes, { mode: file.mode & 0o777 })
      }
      const manifest = {
        bundleId,
        files: files.map((file) => ({
          path: file.relativePath,
          size: file.bytes.byteLength,
          sha256: sha256(file.bytes),
          mode: file.mode & 0o777,
        })),
      }
      await fs.writeFile(path.join(temp, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 })
      try {
        await fs.rename(temp, target)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error
        await this.verifyBundle(bundleId)
        await fs.rm(temp, { recursive: true, force: true })
      }
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  private async verifyBundle(bundleId: string): Promise<SkillResourceDescription> {
    if (!/^[a-f0-9]{64}$/.test(bundleId)) throw skillError('RUN_DEPENDENCY_CHANGED', 'Skill bundle id is invalid')
    const root = path.join(this.bundleRoot, bundleId)
    let manifest: { bundleId: string; files: Array<{ path: string; size: number; sha256: string; mode?: number }> }
    let manifestBytes: Buffer
    try {
      await assertNoSymlinkPath(root)
      manifestBytes = await readStableFile(path.join(root, 'manifest.json'))
      manifest = JSON.parse(decodeUtf8(manifestBytes, `Bundle ${bundleId}/manifest.json`)) as typeof manifest
    } catch {
      throw skillError('RUN_DEPENDENCY_CHANGED', `Skill bundle is missing: ${bundleId}`)
    }
    if (manifest.bundleId !== bundleId || !Array.isArray(manifest.files) || manifest.files.length > MAX_BUNDLE_FILES) {
      throw skillError('RUN_DEPENDENCY_CHANGED', `Skill bundle manifest is invalid: ${bundleId}`)
    }
    let total = 0
    for (const file of manifest.files) {
      if (!isSafeRelativePath(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_RESOURCE_BYTES) {
        throw skillError('RUN_DEPENDENCY_CHANGED', `Skill bundle manifest contains an invalid file: ${bundleId}`)
      }
      total += file.size
      if (total > MAX_BUNDLE_BYTES) throw skillError('RUN_DEPENDENCY_CHANGED', `Skill bundle is too large: ${bundleId}`)
      await assertNoSymlinkPath(path.join(root, ...file.path.split('/')))
      await readAndVerify(path.join(root, ...file.path.split('/')), file.size, file.sha256)
    }
    return { bundleId, root, manifestSha256: sha256(manifestBytes), files: manifest.files }
  }
}

function mergeCandidates(results: readonly SourceResult[]): {
  entries: Candidate[]
  byName: Map<string, Candidate>
  invalidByName: Map<string, Candidate>
  diagnostics: SkillDiagnostic[]
} {
  const byName = new Map<string, Candidate>()
  const invalidByName = new Map<string, Candidate>()
  const diagnostics: SkillDiagnostic[] = []
  const priority: SkillSource[] = ['agent', 'workspace', 'user', 'builtin']
  for (const source of priority) {
    const result = results.find((item) => item.source === source)
    if (!result) continue
    const sameSource = new Map<string, Candidate[]>()
    for (const candidate of result.candidates) {
      if (!candidate.name) continue
      const list = sameSource.get(candidate.name) ?? []
      list.push(candidate)
      sameSource.set(candidate.name, list)
    }
    for (const [name, candidates] of sameSource) {
      const winner = candidates.length === 1 ? candidates[0] : {
        ...candidates[0],
        name,
        occupied: true,
        files: [],
        diagnostics: [{ code: 'SKILL_NAME_CONFLICT', source, name, message: 'Skill name is declared more than once in one source' }],
      }
      if (candidates.length > 1) diagnostics.push(...winner.diagnostics)
      if (!byName.has(name) && !invalidByName.has(name)) {
        if (winner.files.length > 0) byName.set(name, winner)
        else invalidByName.set(name, winner)
      } else {
        diagnostics.push({ code: 'SKILL_OVERRIDDEN', source, name, message: 'Skill is overridden by a higher-priority source' })
      }
    }
  }
  return { entries: [...byName.values()].sort((a, b) => a.name!.localeCompare(b.name!)), byName, invalidByName, diagnostics }
}

function toSummary(candidate: Candidate) {
  return {
    name: candidate.name!,
    description: candidate.description!,
    source: candidate.source,
    explicitOnly: candidate.explicitOnly,
  }
}

/** 读取单个 Skill 目录内的全部常规文件，跳过 .git/node_modules 并拒绝符号链接。 */
export async function collectPackageFiles(packageRoot: string, signal?: AbortSignal, deadline?: string): Promise<BundleFile[]> {
  const files: BundleFile[] = []
  const queue = [packageRoot]
  while (queue.length > 0) {
    checkAbort(signal, deadline)
    const directory = queue.shift()!
    const entries = (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const absolute = path.join(directory, entry.name)
      await assertNoSymlinkPath(absolute)
      if (entry.isDirectory()) {
        queue.push(absolute)
        continue
      }
      if (!entry.isFile()) throw skillError('SKILL_INVALID', 'Skill package contains a special file')
      const relativePath = path.relative(packageRoot, absolute).split(path.sep).join('/')
      if (!isSafeRelativePath(relativePath)) throw skillError('SKILL_INVALID', 'Skill package contains an invalid path')
      const bytes = await readStableFile(absolute)
      if (bytes.byteLength > MAX_RESOURCE_BYTES) throw skillError('SKILL_INVALID', 'Skill resource is too large')
      const stat = await fs.stat(absolute)
      files.push({
        relativePath,
        bytes,
        mode: stat.mode,
      })
      if (files.length > MAX_BUNDLE_FILES) throw skillError('SKILL_INVALID', 'Skill package contains too many files')
    }
  }
  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

async function readStableFile(filePath: string): Promise<Buffer> {
  const handle = await fs.open(filePath, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw skillError('SKILL_INVALID', 'Skill resource is not a regular file')
    const bytes = await handle.readFile()
    const after = await handle.stat()
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ino !== after.ino) {
      throw skillError('SKILL_SOURCE_CHANGED', 'Skill source changed while it was read')
    }
    return bytes
  } finally {
    await handle.close()
  }
}

async function readAndVerify(filePath: string, size: number, expectedHash: string): Promise<Buffer> {
  const bytes = await readStableFile(filePath)
  if (bytes.byteLength !== size || sha256(bytes) !== expectedHash) {
    throw skillError('RUN_DEPENDENCY_CHANGED', `Skill bundle content changed: ${path.basename(filePath)}`)
  }
  return bytes
}

/** 逐段检查路径及已存在祖先，拒绝任何符号链接与非目录中间段。 */
export async function assertNoSymlinkPath(target: string): Promise<void> {
  const absolute = path.resolve(target)
  const parsed = path.parse(absolute)
  let current = parsed.root
  for (const component of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component)
    let stat: fsSync.Stats
    try {
      stat = await fs.lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && current !== absolute)) {
      throw Object.assign(new Error('Skill path must not contain a symbolic link'), { code: 'SKILL_SOURCE_UNAVAILABLE' })
    }
  }
}

/** 解析并校验 SKILL.md 的 UTF-8 编码、frontmatter 与非空正文。 */
export function parseSkillDocument(bytes: Buffer): { name: string; description: string; explicitOnly: boolean; allowedTools?: unknown } {
  const text = decodeUtf8(bytes, 'SKILL.md')
  let parsed: ReturnType<typeof parseSkillFrontmatter>
  try {
    parsed = parseSkillFrontmatter(text)
  } catch {
    throw skillError('SKILL_INVALID', 'SKILL.md frontmatter is invalid')
  }
  const fields = parsed.frontmatter
  const name = typeof fields.name === 'string' ? fields.name : ''
  const description = typeof fields.description === 'string' ? fields.description.trim() : ''
  const explicitOnly = fields['disable-model-invocation'] === true
  if ('disable-model-invocation' in fields && typeof fields['disable-model-invocation'] !== 'boolean') {
    throw skillNamedError('disable-model-invocation must be boolean', name)
  }
  if (!parsed.body.trim()) throw skillNamedError('SKILL.md body is empty', name)
  return { name, description, explicitOnly, allowedTools: fields['allowed-tools'] }
}

/** 解码严格 UTF-8 字节序列（兼容 UTF-8 BOM），非法字节抛出 SKILL_INVALID。 */
export function decodeUtf8(bytes: Buffer, label: string): string {
  const hasBom = bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
  const content = hasBom ? bytes.subarray(3) : bytes
  const text = content.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(content)) {
    throw skillError('SKILL_INVALID', `${label} is not valid UTF-8`)
  }
  return hasBom ? `\ufeff${text}` : text
}

function bundleIdFor(files: readonly BundleFile[], explicitOnly: boolean): string {
  const hash = crypto.createHash('sha256')
  hash.update(`explicitOnly:${explicitOnly ? '1' : '0'}\n`)
  for (const file of files) hash.update(`${file.relativePath}\0${sha256(file.bytes)}\0${file.mode & 0o111 ? 'x' : '-'}\n`)
  return hash.digest('hex')
}

function digestJson(value: unknown): string {
  return sha256(Buffer.from(JSON.stringify(value), 'utf8'))
}

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function isSafeRelativePath(value: string): boolean {
  return value.length > 0 && !path.isAbsolute(value) && !value.split('/').some((part) => part === '' || part === '.' || part === '..')
}

/** 计算 Skill 目录文件集合的内容哈希（SHA-256），用于锁文件追踪与变更核对。 */
export function computeSkillFilesHash(files: readonly SkillPackageFile[]): string {
  const hash = crypto.createHash('sha256')
  const sorted = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  for (const file of sorted) {
    hash.update(`${file.relativePath}\0${sha256(file.bytes)}\n`)
  }
  return hash.digest('hex')
}

/** 规范化宿主路径（仅处理 macOS /var -> /private/var 系统别名）。 */
export function canonicalizeHostPath(input: string): string {
  const resolved = path.resolve(input)
  // macOS exposes /var as a system compatibility symlink; normalize that known
  // host alias without following arbitrary user-controlled path components.
  if (process.platform === 'darwin' && (resolved === '/var' || resolved.startsWith('/var/'))) {
    return path.join('/private/var', path.relative('/var', resolved))
  }
  return resolved
}

function checkAbort(signal?: AbortSignal, deadline?: string): void {
  if (signal?.aborted) throw Object.assign(new Error('Skill preparation was cancelled'), { code: 'RUNTIME_STOPPED' })
  if (deadline && Date.now() >= Date.parse(deadline)) throw skillError('TOOL_TIMEOUT', 'Skill operation deadline exceeded')
}

function skillError(code: string, message: string, diagnostics?: readonly SkillDiagnostic[]): Error & { code: string; diagnostics?: readonly SkillDiagnostic[] } {
  return Object.assign(new Error(message), { code, ...(diagnostics ? { diagnostics } : {}) })
}

function skillNamedError(message: string, name: string): Error & { code: string; skillName?: string } {
  return Object.assign(skillError('SKILL_INVALID', message), name ? { skillName: name } : {})
}

function isSkillError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
}

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readFile, readlink, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { GitChangeFile, GitChangeKind, GitChanges, GitFileDiff } from '@keiko/protocol/gateway'
import { containsPath } from './worktree-paths.js'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const READ_TIMEOUT_MS = 10_000
const FILE_LIMIT = 500
const NEW_FILE_STAT_BYTES = 1024 * 1024
const STAT_CONCURRENCY = 8

/** 状态解析结果；untracked 与 staged/unstaged 均来自 porcelain v2，不推测内容。 */
export interface GitStatusEntry {
  path: string
  previousPath: string | null
  kind: GitChangeKind
  staged: boolean
  unstaged: boolean
  untracked: boolean
}

/** 当前分支与上游；分支名和上游均由 Git 解析，不从配置文件读取。 */
export interface GitBranchState {
  hasHead: boolean
  branch: string | null
  remotes: string[]
  upstream: string | null
  upstreamRemote: string | null
}

/**
 * 子进程环境：移除继承的 `GIT_*`，避免 Gateway 启动环境把命令重定向到其他仓库或索引；
 * 禁止终端与凭据管理器交互。extra 用于显式注入临时索引等受控变量。
 */
export function gitEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', ...extra }
}

/** 只读查询的默认环境：不抢占可选锁，固定英文输出以便识别仓库状态。 */
function readEnvironment(): NodeJS.ProcessEnv {
  return gitEnvironment({ GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LANGUAGE: 'C' })
}

/**
 * 不经过 Shell 执行固定参数的 Git；默认按只读查询设置超时、输出上限与环境。
 * @throws 子进程错误，保留 code、signal、stderr 供调用方映射，不直接返回给客户端。
 */
export async function runGit(directory: string, args: readonly string[], options: {
  env?: NodeJS.ProcessEnv
  timeout?: number
  maxBuffer?: number
} = {}): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    env: options.env ?? readEnvironment(),
    timeout: options.timeout ?? READ_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? MAX_OUTPUT_BYTES,
    windowsHide: true,
  })
  return stdout
}

/** 读取可缺失的 Git 事实；任何失败均返回 null，由调用方决定是否影响结果。 */
export async function optionalGit(directory: string, args: readonly string[]): Promise<string | null> {
  try { return await runGit(directory, args) } catch { return null }
}

/** 构造带稳定 code 的 Git 领域错误；message 只包含固定说明或有界提示。 */
export function gitError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/**
 * 判断已规范化目录与 Git 仓库的关系；不在仓库内返回 none。
 * @throws GIT_UNAVAILABLE 未安装 Git、仓库所有者不受信任或命令失败。
 */
export async function locateRepository(directory: string): Promise<'root' | 'subdirectory' | 'none'> {
  let top: string
  try {
    top = (await runGit(directory, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '')
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: unknown }
    const stderr = typeof failure.stderr === 'string' ? failure.stderr : ''
    if (failure.code === 'ENOENT') throw gitError('GIT_UNAVAILABLE', '未找到 Git，请先安装 Git 并确认 Gateway 的 PATH 可以访问。')
    if (/not a git repository|must be run in a work tree/i.test(stderr)) return 'none'
    if (/dubious ownership/i.test(stderr)) throw gitError('GIT_UNAVAILABLE', 'Git 拒绝访问该仓库：仓库所有者与 Gateway 运行账号不一致，请在终端按 Git 提示处理。')
    throw gitError('GIT_UNAVAILABLE', '无法读取 Git 仓库状态，请在终端检查 Git。')
  }
  if (!top) return 'none'
  try {
    return await realpath(resolve(top)) === await realpath(directory) ? 'root' : 'subdirectory'
  } catch {
    throw gitError('GIT_UNAVAILABLE', '无法读取 Git 仓库根目录，请在终端检查 Git。')
  }
}

/**
 * 读取完整的未提交改动列表；包含全部未跟踪文件，不截断。
 * @throws GIT_UNAVAILABLE 状态读取失败或输出超过 8 MiB。
 */
export async function readStatus(directory: string): Promise<GitStatusEntry[]> {
  let output: string
  try {
    output = await runGit(directory, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])
  } catch {
    throw gitError('GIT_UNAVAILABLE', '无法读取改动列表；改动过多或 Git 不可用时请在终端处理。')
  }
  return parseStatus(output)
}

/** 读取分支、远端与上游；缺失的上游或分支返回 null，不视为错误。 */
export async function readBranchState(directory: string): Promise<GitBranchState> {
  const [branchOutput, headOutput, remoteOutput, upstreamOutput] = await Promise.all([
    optionalGit(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    optionalGit(directory, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    optionalGit(directory, ['remote']),
    optionalGit(directory, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
  ])
  const remotes = (remoteOutput ?? '').split('\n').map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 256).slice(0, 100)
  const upstream = upstreamOutput?.trim() || null
  const upstreamRemote = upstream
    ? [...remotes].sort((left, right) => right.length - left.length).find((remote) => upstream.startsWith(`${remote}/`)) ?? null
    : null
  return {
    hasHead: Boolean(headOutput?.trim()),
    branch: branchOutput?.trim() || null,
    remotes,
    upstream,
    upstreamRemote,
  }
}

/**
 * 读取已授权目录的只读改动摘要；只有仓库根目录返回分支与文件。
 * 行数只为前 500 个文件计算，汇总标志仍覆盖全部改动。
 */
export async function readGitChanges(directory: string): Promise<GitChanges> {
  const repository = await locateRepository(directory)
  if (repository !== 'root') return emptyChanges(repository)
  const [entries, state] = await Promise.all([readStatus(directory), readBranchState(directory)])
  const divergence = state.upstream && state.hasHead
    ? parseDivergence(await optionalGit(directory, ['rev-list', '--left-right', '--count', `HEAD...${state.upstream}`, '--']))
    : null

  const listed = entries.slice(0, FILE_LIMIT)
  const tracked = state.hasHead && listed.some((entry) => !entry.untracked)
    ? parseNumstat(await optionalGit(directory, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '--find-renames', 'HEAD', '--']) ?? '')
    : new Map<string, LineStats>()
  const files = new Array<GitChangeFile>(listed.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, listed.length) }, async () => {
    for (let index = next++; index < listed.length; index = next++) {
      const item = listed[index]!
      const stats = item.untracked || !state.hasHead
        ? await readNewFileStats(directory, item.path)
        : tracked.get(item.path) ?? { additions: null, deletions: null }
      files[index] = { ...item, ...stats }
    }
  }))

  return {
    repository,
    hasHead: state.hasHead,
    branch: state.branch,
    remotes: state.remotes,
    upstream: state.upstream,
    upstreamRemote: state.upstreamRemote,
    ahead: divergence?.ahead ?? null,
    behind: divergence?.behind ?? null,
    hasStagedChanges: entries.some((entry) => entry.staged),
    hasUnstagedChanges: entries.some((entry) => entry.unstaged),
    hasConflicts: entries.some((entry) => entry.kind === 'conflicted'),
    totalFiles: entries.length,
    truncated: entries.length > listed.length,
    additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
    deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    files,
  }
}

const EVIDENCE_FILE_LIMIT = 300
const EVIDENCE_STAT_BYTES = 8 * 1024
const EVIDENCE_PATCH_BYTES = 16 * 1024
const EVIDENCE_DIFF_FILES = 32
const EVIDENCE_NEW_FILE_BYTES = 1024 * 1024
const TRUNCATION_MARKER = '\n... [diff truncated]'

/**
 * 为提交信息生成采集有界 Git 证据：文件列表优先保留，补丁共享 16 KiB 预算并跨目录抽样。
 * excludedRoots 内的文件只列路径，不读取内容；不经过外部 diff 驱动或 textconv。
 * @param files 已按提交范围筛选的改动，调用方保证非空。
 */
export async function collectCommitEvidence(directory: string, input: {
  files: readonly GitStatusEntry[]
  hasHead: boolean
  includeUnstaged: boolean
  excludedRoots: readonly string[]
}): Promise<string> {
  const { files, hasHead, includeUnstaged } = input
  const isProtected = await protectedPathMatcher(directory, input.excludedRoots)
  const listing = files.slice(0, EVIDENCE_FILE_LIMIT)
    .map((file) => `- ${file.kind.toUpperCase()}: ${file.previousPath ? `${file.previousPath} -> ` : ''}${file.path}`)
  if (files.length > listing.length) listing.push(`- …… 另有 ${files.length - listing.length} 个文件未列出`)
  const sections = [`待提交文件列表（共 ${files.length} 个）：\n${listing.join('\n')}`]

  const statArgs = hasHead
    ? ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--stat', '--find-renames', ...(includeUnstaged ? ['HEAD'] : ['--cached']), '--']
    : ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--stat', '--cached', '--']
  const stat = await optionalGit(directory, statArgs)
  if (stat?.trim()) sections.push(`--- Stat ---\n${truncateUtf8(stat.trim(), EVIDENCE_STAT_BYTES)}`)

  const readable = files.filter((file) => !isProtected(file.path) && !(file.previousPath && isProtected(file.previousPath)))
  const hidden = files.length - readable.length
  const source = readable.filter((file) => !isGeneratedFile(file.path))
  const generated = readable.filter((file) => isGeneratedFile(file.path))
  const selected = [
    ...sampleFiles(source, EVIDENCE_DIFF_FILES),
    ...sampleFiles(generated, Math.max(0, EVIDENCE_DIFF_FILES - source.length)),
  ]
  const patches = new Map<GitStatusEntry, string>()
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, selected.length) }, async () => {
    for (let index = next++; index < selected.length; index = next++) {
      const file = selected[index]!
      try {
        const patch = await readFilePatch(directory, file, hasHead, includeUnstaged)
        if (patch) patches.set(file, truncateUtf8(patch, EVIDENCE_PATCH_BYTES))
      } catch { /* 读取失败的文件仍保留在列表中。 */ }
    }
  }))

  let truncated = selected.length < readable.length
  let remainingBytes = EVIDENCE_PATCH_BYTES
  let remainingWeight = selected.reduce((sum, file) => sum + patchWeight(file), 0)
  for (const file of selected) {
    const weight = patchWeight(file)
    const budget = remainingWeight > 0 ? Math.floor(remainingBytes * weight / remainingWeight) : 0
    remainingWeight -= weight
    const patch = patches.get(file)
    if (!patch) { truncated = true; continue }
    const header = `--- Diff: ${file.path} ---\n`
    const patchBudget = budget - Buffer.byteLength(header) - 2
    if (patchBudget <= Buffer.byteLength(TRUNCATION_MARKER)) { truncated = true; continue }
    const excerpt = truncateUtf8(patch, patchBudget)
    truncated ||= excerpt !== patch || patch.endsWith(TRUNCATION_MARKER)
    const section = header + excerpt
    sections.push(section)
    remainingBytes -= Buffer.byteLength(section) + 2
  }
  if (hidden) sections.push(`另有 ${hidden} 个文件位于受保护目录，只列出路径，未读取内容。`)
  if (truncated) sections.push('Diff 已采样或截断：改动范围以完整文件列表和 Stat 为准，不推测未展示的实现。')
  return sections.join('\n\n')
}

const FILE_DIFF_BYTES = 512 * 1024

/**
 * 读取单个未提交文件相对 HEAD 的只读差异，供用户审阅。
 * 只接受当前 status 列出的路径，忽略文件与未改动文件不可读取；excludedRoots 内的文件拒绝读取正文。
 * 不经过外部 diff 驱动或 textconv；补丁超过 512 KiB 时按整行截断，不作为错误。
 * @param directory 已确认的仓库根目录。
 * @throws GIT_CHANGE_NOT_FOUND 路径当前没有未提交的改动；PATH_ESCAPE 位于受保护目录；GIT_UNAVAILABLE 读取失败。
 */
export async function readGitFileDiff(directory: string, file: string, excludedRoots: readonly string[]): Promise<GitFileDiff> {
  const [entries, head] = await Promise.all([
    readStatus(directory),
    optionalGit(directory, ['rev-parse', '--verify', '--quiet', 'HEAD']),
  ])
  const change = entries.find((item) => item.path === file)
  if (!change) throw gitError('GIT_CHANGE_NOT_FOUND', '该文件当前没有未提交的改动，请刷新改动列表。')
  const isProtected = await protectedPathMatcher(directory, excludedRoots)
  if (isProtected(change.path) || (change.previousPath && isProtected(change.previousPath))) {
    throw gitError('PATH_ESCAPE', '该文件位于当前访问模式下的受保护目录，不显示差异内容。')
  }
  if (change.untracked || !head?.trim()) return newFileDiff(directory, change.path)

  const paths = change.previousPath ? [change.previousPath, change.path] : [change.path]
  let output: string
  let overflow = false
  try {
    output = await runGit(directory, [
      '--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color',
      '--unified=3', '--find-renames', 'HEAD', '--', ...paths,
    ])
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown }
    if (failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw gitError('GIT_UNAVAILABLE', '无法读取文件差异，请在终端检查 Git。')
    output = typeof failure.stdout === 'string' ? failure.stdout : ''
    overflow = true
  }
  if (/^Binary files .* differ$/m.test(output.slice(0, 64 * 1024))) {
    return { path: change.path, patch: '', binary: true, truncated: false }
  }
  const limited = limitPatch(output.replace(/\n$/, ''), FILE_DIFF_BYTES)
  return { path: change.path, patch: limited.patch, binary: false, truncated: overflow || limited.truncated }
}

/** 受保护目录匹配：按仓库真实路径拼接相对路径，排除根先尽量解析为真实路径。 */
async function protectedPathMatcher(directory: string, excludedRoots: readonly string[]): Promise<(path: string) => boolean> {
  const root = await realpath(directory)
  const protectedRoots = await Promise.all(excludedRoots.map((item) => realpath(item).catch(() => resolve(item))))
  return (path: string) => protectedRoots.some((item) => containsPath(item, resolve(root, path)))
}

/** 按 UTF-8 字节上限保留整行；单行超限时返回空补丁并标记截断。 */
function limitPatch(text: string, maxBytes: number): { patch: string; truncated: boolean } {
  const data = Buffer.from(text)
  if (data.byteLength <= maxBytes) return { patch: text, truncated: false }
  const cut = data.lastIndexOf(0x0a, maxBytes)
  return { patch: cut > 0 ? data.subarray(0, cut).toString('utf8') : '', truncated: true }
}

/** 未跟踪或尚无 HEAD 的文件按新增合成补丁；符号链接只展示链接目标文本。 */
async function newFileDiff(directory: string, path: string): Promise<GitFileDiff> {
  const read = await readWorkingPrefix(directory, path, FILE_DIFF_BYTES)
  if (!read) return { path, patch: '', binary: false, truncated: false }
  if (isBinary(read.data)) return { path, patch: '', binary: true, truncated: false }
  let text = read.data.toString('utf8')
  if (read.truncated) {
    const cut = read.data.lastIndexOf(0x0a)
    text = cut > 0 ? read.data.subarray(0, cut + 1).toString('utf8') : ''
  }
  const lines = text ? text.split('\n') : []
  if (text.endsWith('\n')) lines.pop()
  const patch = [`diff --git a/${path} b/${path}`, 'new file', '--- /dev/null', `+++ b/${path}`,
    ...(lines.length ? [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)] : []),
    ...(text && !text.endsWith('\n') && !read.truncated ? ['\\ No newline at end of file'] : [])].join('\n')
  return { path, patch, binary: false, truncated: read.truncated }
}

/**
 * 有界读取工作区文件前缀；父目录解析后须仍在仓库内，符号链接只返回链接目标，不跟随读取。
 * 文件不存在、不是普通文件或不可读时返回 null。
 */
async function readWorkingPrefix(directory: string, path: string, limit: number): Promise<{ data: Buffer; truncated: boolean } | null> {
  try {
    const root = await realpath(directory)
    const absolute = join(root, path)
    if (!containsPath(root, await realpath(dirname(absolute)))) return null
    const details = await lstat(absolute)
    if (details.isSymbolicLink()) return { data: Buffer.from(await readlink(absolute), 'utf8'), truncated: false }
    if (!details.isFile()) return null
    const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0)
      return { data: buffer.subarray(0, Math.min(bytesRead, limit)), truncated: bytesRead > limit }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

interface LineStats {
  additions: number | null
  deletions: number | null
}

function emptyChanges(repository: 'subdirectory' | 'none'): GitChanges {
  return {
    repository, hasHead: false, branch: null, remotes: [], upstream: null, upstreamRemote: null,
    ahead: null, behind: null, hasStagedChanges: false, hasUnstagedChanges: false, hasConflicts: false,
    totalFiles: 0, truncated: false, additions: 0, deletions: 0, files: [],
  }
}

/** 解析 `status --porcelain=v2 -z`；忽略不安全路径，不识别的记录直接跳过。 */
function parseStatus(output: string): GitStatusEntry[] {
  const records = output.split('\0')
  const entries: GitStatusEntry[] = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record) continue
    if (record.startsWith('? ')) {
      const path = safePath(record.slice(2))
      if (path) entries.push(entry(path, null, '??', true))
    } else if (record.startsWith('1 ')) {
      const parsed = splitRecord(record, 8)
      const path = parsed && safePath(parsed.path)
      if (parsed && path) entries.push(entry(path, null, parsed.fields[1] ?? '', false))
    } else if (record.startsWith('2 ')) {
      const parsed = splitRecord(record, 9)
      const previousPath = safePath(records[index + 1] ?? '')
      index += 1
      const path = parsed && safePath(parsed.path)
      if (parsed && path) entries.push(entry(path, previousPath, parsed.fields[1] ?? '', false))
    } else if (record.startsWith('u ')) {
      const parsed = splitRecord(record, 10)
      const path = parsed && safePath(parsed.path)
      if (path) entries.push(entry(path, null, 'UU', false))
    }
  }
  return entries
}

function splitRecord(record: string, fieldCount: number): { fields: string[]; path: string } | null {
  const fields: string[] = []
  let rest = record
  for (let index = 0; index < fieldCount; index += 1) {
    const separator = rest.indexOf(' ')
    if (separator < 0) return null
    fields.push(rest.slice(0, separator))
    rest = rest.slice(separator + 1)
  }
  return rest ? { fields, path: rest } : null
}

function entry(path: string, previousPath: string | null, xy: string, untracked: boolean): GitStatusEntry {
  const [index = '.', workTree = '.'] = xy
  return {
    path, previousPath, kind: changeKind(xy),
    staged: index !== '.' && index !== '?',
    unstaged: untracked || workTree !== '.',
    untracked,
  }
}

function changeKind(xy: string): GitChangeKind {
  if (xy === '??') return 'added'
  if (xy === 'AA' || xy === 'DD' || xy.includes('U')) return 'conflicted'
  if (xy.includes('R')) return 'renamed'
  if (xy.includes('C')) return 'copied'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('A')) return 'added'
  return 'modified'
}

function safePath(path: string): string | null {
  if (!path || path.includes('\0') || path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path) || path.split(/[\\/]/).includes('..')) return null
  return path
}

function parseDivergence(output: string | null): { ahead: number; behind: number } | null {
  const [left, right] = output?.trim().split(/\s+/, 2) ?? []
  const ahead = Number(left)
  const behind = Number(right)
  return Number.isSafeInteger(ahead) && ahead >= 0 && Number.isSafeInteger(behind) && behind >= 0 ? { ahead, behind } : null
}

/** 解析 `diff --numstat -z`；重命名记录的路径字段为空，后随原路径与新路径。 */
function parseNumstat(output: string): Map<string, LineStats> {
  const records = output.split('\0')
  const stats = new Map<string, LineStats>()
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record) continue
    const first = record.indexOf('\t')
    const second = first < 0 ? -1 : record.indexOf('\t', first + 1)
    if (first < 0 || second < 0) continue
    const inline = record.slice(second + 1)
    const path = inline || records[index + 2]
    if (!inline) index += 2
    if (path) stats.set(path, { additions: lineCount(record.slice(0, first)), deletions: lineCount(record.slice(first + 1, second)) })
  }
  return stats
}

function lineCount(value: string): number | null {
  if (value === '-') return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

async function readNewFileStats(directory: string, path: string): Promise<LineStats> {
  const data = await readWorkingFile(directory, path, NEW_FILE_STAT_BYTES)
  if (!data || isBinary(data)) return { additions: null, deletions: null }
  return { additions: countLines(data.toString('utf8')), deletions: 0 }
}

/**
 * 读取工作区文件或符号链接目标文本；父目录解析后必须仍在仓库内，超过上限返回 null。
 * 文件不存在或不可读返回 null，不让单个文件中断整次查询。
 */
async function readWorkingFile(directory: string, path: string, limit: number): Promise<Buffer | null> {
  try {
    const root = await realpath(directory)
    const absolute = join(root, path)
    if (!containsPath(root, await realpath(dirname(absolute)))) return null
    const details = await lstat(absolute)
    if (details.isSymbolicLink()) return Buffer.from(await readlink(absolute), 'utf8')
    if (!details.isFile() || details.size > limit) return null
    return await readFile(absolute)
  } catch {
    return null
  }
}

function isBinary(data: Buffer): boolean {
  return data.subarray(0, 8000).includes(0)
}

function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** 单文件补丁；未跟踪或尚无 HEAD 的新文件从工作区合成，其他文件使用 Git diff。 */
async function readFilePatch(directory: string, file: GitStatusEntry, hasHead: boolean, includeUnstaged: boolean): Promise<string> {
  if (includeUnstaged && (file.untracked || !hasHead)) return newFilePatch(directory, file.path)
  const paths = file.previousPath ? [file.previousPath, file.path] : [file.path]
  const output = await runGit(directory, [
    '--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color',
    '--unified=3', '--find-renames', ...(includeUnstaged ? ['HEAD'] : ['--cached']), '--', ...paths,
  ], { maxBuffer: 4 * 1024 * 1024 })
  return output.trim()
}

async function newFilePatch(directory: string, path: string): Promise<string> {
  const data = await readWorkingFile(directory, path, EVIDENCE_NEW_FILE_BYTES)
  if (!data) return ''
  if (isBinary(data)) return `Binary file ${path} has been added.`
  const text = data.toString('utf8')
  const lines = text ? text.split('\n') : []
  if (text.endsWith('\n')) lines.pop()
  return [`diff --git a/${path} b/${path}`, 'new file', '--- /dev/null', `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n')
}

/** 按 UTF-8 字节截断，截断标记计入预算，不切开多字节字符。 */
function truncateUtf8(text: string, maxBytes: number): string {
  const data = Buffer.from(text)
  if (data.byteLength <= maxBytes) return text
  const prefix = new TextDecoder().decode(data.subarray(0, Math.max(0, maxBytes - Buffer.byteLength(TRUNCATION_MARKER))), { stream: true })
  return prefix + TRUNCATION_MARKER
}

/** 在完整有序列表上均匀抽样，避免靠后的目录完全没有补丁覆盖。 */
function sampleFiles(files: readonly GitStatusEntry[], limit: number): GitStatusEntry[] {
  if (files.length <= limit) return [...files]
  return Array.from({ length: limit }, (_, slot) => files[Math.floor(slot * files.length / limit)]!)
}

/** 源码补丁比锁文件和常见生成产物获得更多预算。 */
function patchWeight(file: GitStatusEntry): number {
  return isGeneratedFile(file.path) ? 1 : 4
}

function isGeneratedFile(path: string): boolean {
  return /(?:^|\/)(?:[^/]+-lock\.(?:json|yaml)|[^/]+\.lockb?|npm-shrinkwrap\.json|dist|build|vendor|__generated__|generated)(?:\/|$)|(?:\.generated\.|\.min\.|\.map$)|(?:^|\/)drizzle\/meta\//u.test(path)
}

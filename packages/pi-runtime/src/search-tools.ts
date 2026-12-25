import { AsyncLocalStorage } from 'node:async_hooks'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
  type GrepToolDetails,
} from '@earendil-works/pi-coding-agent'
import { streamRipgrep } from './ripgrep.js'
import {
  buildNoMatchesMessage,
  classifyRipgrepArgumentError,
  isSmartCaseInsensitive,
  needsMultilineMode,
  normalizeFindPattern,
  normalizeGrepGlob,
  repairRustRegexPattern,
} from './search-patterns.js'

export { normalizeFindPattern, normalizeGrepGlob, isSmartCaseInsensitive, matchPosixGlob, repairRustRegexPattern } from './search-patterns.js'

export type GrepOutputMode = 'content' | 'files_with_matches' | 'count'

/** Keiko 扩展后的 grep 执行输入；所有新增字段均保持可选以兼容历史 Run 恢复与审批校验。 */
export interface KeikoGrepToolInput {
  pattern?: string
  patterns?: string[]
  path?: string
  glob?: string
  type?: string
  outputMode?: GrepOutputMode
  literal?: boolean
  ignoreCase?: boolean
  includeIgnored?: boolean
  context?: number
  limit?: number
  maxPerFile?: number
  offset?: number
}

/** Keiko 扩展后的 find 执行输入；保留 Pi 原生契约并增加可选忽略规则覆盖。 */
export interface KeikoFindToolInput {
  pattern: string
  path?: string
  limit?: number
  includeIgnored?: boolean
}

const DEFAULT_GREP_LIMIT = 100
const DEFAULT_MAX_PER_FILE = 15
const MAX_PATTERNS_COUNT = 20
const FIND_MTIME_SORT_CAP = 2000
const FIND_STAT_CONCURRENCY = 32
const MAX_OVERSIZED_REPORTED_FILES = 5

interface FindExecutionContext {
  signal: AbortSignal | undefined
  includeIgnored: boolean
}

/** 保留 Pi 的 find 契约与结果格式，通过受管 rg 实现 smart-case、忽略覆盖与有界 mtime 排序。 */
export function createLocalFindDefinition(cwd: string): ReturnType<typeof createFindToolDefinition> {
  const contexts = new AsyncLocalStorage<FindExecutionContext>()
  const definition = createFindToolDefinition(cwd, { operations: {
    exists: async (target) => {
      try { return (await stat(target)).isDirectory() }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    },
    glob: async (pattern, directory, options) => {
      const effectivePattern = normalizeFindPattern(pattern)
      if (!effectivePattern) return []
      const runtime = contexts.getStore()
      const signal = runtime?.signal
      const includeIgnored = runtime?.includeIgnored === true
      const limit = Math.max(1, Math.floor(options.limit))
      const sortBudget = Math.max(limit, FIND_MTIME_SORT_CAP)
      const globFlag = isSmartCaseInsensitive(effectivePattern) ? `--iglob=${effectivePattern}` : `--glob=${effectivePattern}`
      const ignoreGlobs = includeIgnored
        ? ['--glob=!**/.git/**']
        : options.ignore.map((ignored) => `--glob=!${ignored}`)
      const args = [
        '--files', '--null', '--hidden',
        ...(includeIgnored ? ['--no-ignore'] : []),
        globFlag,
        ...ignoreGlobs,
        '.',
      ]
      const files: string[] = []
      let exceededSortBudget = false
      let bytes = 0
      await streamRipgrep(args, directory, signal, (file) => {
        const absolute = path.resolve(directory, file)
        if (files.length >= sortBudget) {
          exceededSortBudget = true
          return false
        }
        files.push(absolute)
        const relative = path.relative(directory, absolute).split(path.sep).join('/')
        bytes += Buffer.byteLength(relative, 'utf8') + (files.length > 1 ? 1 : 0)
        // 未超过排序窗口前继续收集，以按修改时间倒序返回最近改动的匹配文件；超出窗口或字节预算则停止。
        return files.length < sortBudget && (files.length < limit || bytes <= DEFAULT_MAX_BYTES * 4)
      }, '\0')
      if (files.length <= 1 || exceededSortBudget) {
        return files.slice(0, limit)
      }
      const sorted = await sortFilesByMtimeDesc(files, directory, signal)
      return sorted.slice(0, limit)
    },
  } })
  return {
    ...definition,
    execute: (toolCallId, rawInput, signal, onUpdate, context) => {
      const input = rawInput as KeikoFindToolInput
      return contexts.run({ signal, includeIgnored: input.includeIgnored === true }, async () => {
        signal?.throwIfAborted()
        // Pi 的默认取消会立即拒绝；取消交给 operations，等待 rg 退出后再结束本次调用。
        const result = await definition.execute(toolCallId, input, undefined, onUpdate, context)
        signal?.throwIfAborted()
        return result
      })
    },
  }
}

/**
 * 保留 Pi grep 契约并升级检索能力：
 * - 默认 rg 正则与 smart-case，支持 `patterns` 多模、`outputMode`、`maxPerFile`、`type`、`includeIgnored` 与 `offset`；
 * - 目录搜索以 target 为 cwd 搜索 `.`，确保 `--glob` 严格相对 path 生效；
 * - 对 > 1 MiB 单行记录以 O(1) 内存跳过并汇报，对非量词裸大括号执行一次保守自修复；
 * - 秘密调用先脱敏路径与文本再截断，不回显进程诊断与模式细节。
 */
export function createLocalGrepDefinition(cwd: string, redactSecrets?: (value: string) => string): ReturnType<typeof createGrepToolDefinition> {
  const definition = createGrepToolDefinition(cwd)
  return {
    ...definition,
    execute: async (_toolCallId, rawInput, signal, _onUpdate, context) => {
      signal?.throwIfAborted()
      const input = rawInput as KeikoGrepToolInput
      const patterns = resolveGrepPatterns(input)
      const baseCwd = context?.cwd ?? cwd
      const target = path.resolve(baseCwd, input.path || '.')
      const directory = (await stat(target)).isDirectory()
      const outputMode: GrepOutputMode = input.outputMode ?? 'content'
      const literal = input.literal === true
      const includeIgnored = input.includeIgnored === true
      const limit = Math.max(1, Math.floor(input.limit ?? DEFAULT_GREP_LIMIT))
      const offset = Math.max(0, Math.floor(input.offset ?? 0))
      const surrounding = outputMode === 'content'
        ? Math.min(Math.max(0, Math.floor(input.context ?? 0)), Number.MAX_SAFE_INTEGER)
        : 0
      const maxPerFile = outputMode === 'content'
        ? (input.maxPerFile !== undefined
          ? Math.min(Math.max(0, Math.floor(input.maxPerFile)), Number.MAX_SAFE_INTEGER)
          : (directory ? DEFAULT_MAX_PER_FILE : 0))
        : 0
      const insideGitRepo = await isInsideGitRepository(directory ? target : path.dirname(target))
      const targetInsideDotGit = isPathInsideDotGit(target)
      const normalizedGlob = input.glob ? normalizeGrepGlob(input.glob) : undefined

      const runCwd = directory ? target : baseCwd
      const searchTarget = directory ? '.' : target

      const runWithPatterns = (activePatterns: readonly string[]) => executeGrepOnce({
        patterns: activePatterns,
        target,
        directory,
        runCwd,
        searchTarget,
        outputMode,
        literal,
        ignoreCase: input.ignoreCase,
        includeIgnored,
        insideGitRepo,
        targetInsideDotGit,
        glob: normalizedGlob,
        type: input.type,
        surrounding,
        limit,
        maxPerFile,
        offset,
        signal,
        redactSecrets,
      })

      let executionResult: GrepExecutionOutcome
      let autoRepairedBraces = false
      try {
        executionResult = await runWithPatterns(patterns)
      } catch (error: unknown) {
        signal?.throwIfAborted()
        const rawMessage = error instanceof Error ? error.message : ''
        // 仅当正则解析报错时尝试保守修复非量词裸大括号；修复后仍失败则抛出原始诊断。
        if (!literal && /^(?:rg: )?regex parse error:/u.test(rawMessage)) {
          const repaired = patterns.map((item) => repairRustRegexPattern(item))
          if (repaired.some((item) => item.changed)) {
            try {
              executionResult = await runWithPatterns(repaired.map((item) => item.repaired))
              autoRepairedBraces = true
            } catch {
              throw formatGrepError(error, literal, redactSecrets)
            }
          } else {
            throw formatGrepError(error, literal, redactSecrets)
          }
        } else {
          throw formatGrepError(error, literal, redactSecrets)
        }
      }

      return finalizeGrepResult(executionResult, {
        outputMode,
        literal,
        patterns,
        glob: normalizedGlob,
        type: input.type,
        includeIgnored,
        limit,
        maxPerFile,
        offset,
        autoRepairedBraces,
        redactSecrets: Boolean(redactSecrets),
      })
    },
  }
}

interface GrepRunParams {
  patterns: readonly string[]
  target: string
  directory: boolean
  runCwd: string
  searchTarget: string
  outputMode: GrepOutputMode
  literal: boolean
  ignoreCase?: boolean
  includeIgnored: boolean
  insideGitRepo: boolean
  targetInsideDotGit: boolean
  glob?: string
  type?: string
  surrounding: number
  limit: number
  maxPerFile: number
  offset: number
  signal: AbortSignal | undefined
  redactSecrets?: (value: string) => string
}

interface GrepExecutionOutcome {
  lines: string[]
  returnedCount: number
  hasMoreResults: boolean
  byteLimitReached: boolean
  linesTruncated: boolean
  perFileCappedFiles: number
  oversizedSkippedCount: number
  oversizedFiles: string[]
}

async function executeGrepOnce(params: GrepRunParams): Promise<GrepExecutionOutcome> {
  const args = buildCommonRipgrepArgs(params)
  if (params.outputMode === 'files_with_matches') {
    return executeFilesWithMatches(args, params)
  }
  if (params.outputMode === 'count') {
    return executeCountMode(args, params)
  }
  return executeContentMode(args, params)
}

function buildCommonRipgrepArgs(params: GrepRunParams): string[] {
  const args = ['--color=never', '--hidden']
  if (params.includeIgnored) args.push('--no-ignore')
  if (params.ignoreCase === true) args.push('--ignore-case')
  else if (params.ignoreCase === false) args.push('--case-sensitive')
  else args.push('--smart-case')
  if (params.literal) args.push('--fixed-strings')
  if (needsMultilineMode(params.patterns, params.literal)) args.push('--multiline')
  if (params.offset > 0 || params.outputMode !== 'content') args.push('--sort=path')
  if (params.glob) args.push('--glob', params.glob)
  if (!params.targetInsideDotGit) args.push('--glob=!.git/**')
  if (!params.insideGitRepo && !params.includeIgnored) args.push('--glob=!**/node_modules/**')
  if (params.type) args.push('--type', params.type)
  return args
}

function appendPatternsAndTarget(args: string[], patterns: readonly string[], searchTarget: string): string[] {
  const full = [...args]
  for (const pattern of patterns) {
    full.push('-e', pattern)
  }
  full.push('--', searchTarget)
  return full
}

async function executeFilesWithMatches(baseArgs: string[], params: GrepRunParams): Promise<GrepExecutionOutcome> {
  const args = appendPatternsAndTarget(['--files-with-matches', '--null', ...baseArgs], params.patterns, params.searchTarget)
  const lines: string[] = []
  let seen = 0
  let returnedCount = 0
  let hasMoreResults = false
  let bytes = 0
  let byteLimitReached = false

  await streamRipgrep(args, params.runCwd, params.signal, (rawPath) => {
    if (!rawPath) return
    if (seen < params.offset) {
      seen++
      return
    }
    if (returnedCount >= params.limit) {
      hasMoreResults = true
      return false
    }
    const safePath = formatDisplayPath(rawPath, params)
    const nextBytes = bytes + Buffer.byteLength(safePath, 'utf8') + (lines.length > 0 ? 1 : 0)
    if (nextBytes > DEFAULT_MAX_BYTES) {
      byteLimitReached = true
      hasMoreResults = true
      return false
    }
    lines.push(safePath)
    bytes = nextBytes
    returnedCount++
    seen++
    return true
  }, '\0')

  return {
    lines,
    returnedCount,
    hasMoreResults,
    byteLimitReached,
    linesTruncated: false,
    perFileCappedFiles: 0,
    oversizedSkippedCount: 0,
    oversizedFiles: [],
  }
}

async function executeCountMode(baseArgs: string[], params: GrepRunParams): Promise<GrepExecutionOutcome> {
  const args = appendPatternsAndTarget(
    ['--count-matches', '--with-filename', '--no-heading', '--null', ...baseArgs],
    params.patterns,
    params.searchTarget,
  )
  const lines: string[] = []
  let seen = 0
  let returnedCount = 0
  let hasMoreResults = false
  let bytes = 0
  let byteLimitReached = false

  await streamRipgrep(args, params.runCwd, params.signal, (record) => {
    if (!record) return
    const nul = record.indexOf('\0')
    if (nul === -1) return
    const rawPath = record.slice(0, nul)
    const countText = record.slice(nul + 1).trim()
    if (seen < params.offset) {
      seen++
      return
    }
    if (returnedCount >= params.limit) {
      hasMoreResults = true
      return false
    }
    const safePath = formatDisplayPath(rawPath, params)
    const rendered = `${safePath}: ${countText}`
    const nextBytes = bytes + Buffer.byteLength(rendered, 'utf8') + (lines.length > 0 ? 1 : 0)
    if (nextBytes > DEFAULT_MAX_BYTES) {
      byteLimitReached = true
      hasMoreResults = true
      return false
    }
    lines.push(rendered)
    bytes = nextBytes
    returnedCount++
    seen++
    return true
  }, '\n')

  return {
    lines,
    returnedCount,
    hasMoreResults,
    byteLimitReached,
    linesTruncated: false,
    perFileCappedFiles: 0,
    oversizedSkippedCount: 0,
    oversizedFiles: [],
  }
}

async function executeContentMode(baseArgs: string[], params: GrepRunParams): Promise<GrepExecutionOutcome> {
  const modeArgs = ['--json', '--line-number', ...baseArgs]
  if (params.surrounding > 0) modeArgs.push('--context', String(params.surrounding))
  if (params.maxPerFile > 0) modeArgs.push('--max-count', String(params.maxPerFile + 1))
  const args = appendPatternsAndTarget(modeArgs, params.patterns, params.searchTarget)

  const lines: string[] = []
  let bytes = 0
  let seenMatches = 0
  let returnedMatches = 0
  let hasMoreResults = false
  let byteLimitReached = false
  let linesTruncated = false

  let currentFileRaw: string | undefined
  let currentFileMatches = 0
  let currentFileCapped = false
  let currentFileLastKeptLine = 0
  let pendingContext: Array<{ line: number; text: string }> = []
  let limitHit = false
  let trailingContextFile: string | undefined
  let trailingContextEnd = 0

  const perFileCappedSet = new Set<string>()
  let oversizedSkippedCount = 0
  const oversizedFileSet = new Set<string>()

  const pushRenderedLine = (safePath: string, lineNumber: number, text: string, isMatch: boolean): boolean => {
    const safeText = params.redactSecrets ? params.redactSecrets(text) : text
    const segments = safeText.replace(/\r?\n$/u, '').split(/\r?\n/u)
    for (let index = 0; index < segments.length; index++) {
      const truncated = truncateLine(segments[index]!)
      linesTruncated ||= truncated.wasTruncated
      const currentLine = lineNumber + index
      const rendered = isMatch
        ? `${safePath}:${currentLine}: ${truncated.text}`
        : `${safePath}-${currentLine}- ${truncated.text}`
      const nextBytes = bytes + Buffer.byteLength(rendered, 'utf8') + (lines.length > 0 ? 1 : 0)
      if (nextBytes > DEFAULT_MAX_BYTES) {
        byteLimitReached = true
        hasMoreResults = true
        return false
      }
      lines.push(rendered)
      bytes = nextBytes
    }
    return true
  }

  await streamRipgrep(args, params.runCwd, params.signal, (rawLine) => {
    const event = parseGrepEvent(rawLine)
    if (!event) return
    if (event.type === 'begin') {
      currentFileRaw = event.path
      currentFileMatches = 0
      currentFileCapped = false
      currentFileLastKeptLine = 0
      pendingContext = []
      return
    }
    if (event.type === 'end') {
      currentFileRaw = undefined
      pendingContext = []
      return
    }

    const safePath = formatDisplayPath(event.path, params)
    if (event.type === 'context') {
      if (limitHit) {
        if (event.path === trailingContextFile && event.line <= trailingContextEnd) {
          return pushRenderedLine(safePath, event.line, event.text, false)
        }
        // 等待后续真实 match 事件确认是否存在更多未截断命中，避免提前停止漏判 hasMoreResults。
        return true
      }
      if (currentFileCapped) {
        if (event.line <= currentFileLastKeptLine + params.surrounding) {
          return pushRenderedLine(safePath, event.line, event.text, false)
        }
        return true
      }
      if (seenMatches < params.offset) {
        // 仍在跳过分页偏移，缓存最近上下文供首条保留匹配前置输出。
        pendingContext.push({ line: event.line, text: event.text })
        if (pendingContext.length > params.surrounding) pendingContext.shift()
        return true
      }
      return pushRenderedLine(safePath, event.line, event.text, false)
    }

    // match 事件
    if (params.maxPerFile > 0 && currentFileMatches >= params.maxPerFile) {
      currentFileCapped = true
      perFileCappedSet.add(safePath)
      return true
    }

    if (limitHit) {
      hasMoreResults = true
      const inTrailingWindow = event.path === trailingContextFile && event.line <= trailingContextEnd
      if (inTrailingWindow) {
        if (!pushRenderedLine(safePath, event.line, event.text, false)) return false
        return event.line < trailingContextEnd
      }
      return false
    }

    currentFileMatches++
    if (seenMatches < params.offset) {
      seenMatches++
      pendingContext = []
      return true
    }

    if (pendingContext.length > 0) {
      for (const ctx of pendingContext) {
        if (!pushRenderedLine(safePath, ctx.line, ctx.text, false)) return false
      }
      pendingContext = []
    }

    if (!pushRenderedLine(safePath, event.line, event.text, true)) return false
    seenMatches++
    returnedMatches++
    const lineSpan = Math.max(1, event.text.replace(/\r?\n$/u, '').split(/\r?\n/u).length)
    currentFileLastKeptLine = event.line + lineSpan - 1

    if (returnedMatches >= params.limit) {
      limitHit = true
      trailingContextFile = event.path
      trailingContextEnd = currentFileLastKeptLine + params.surrounding
      if (params.surrounding === 0) {
        // 继续消费后续事件以确认是否存在更多命中，但不立刻截断单条额外判断。
        return true
      }
    }
    return true
  }, '\n', {
    onOversizedRecord: () => {
      oversizedSkippedCount++
      if (currentFileRaw && oversizedFileSet.size < MAX_OVERSIZED_REPORTED_FILES) {
        oversizedFileSet.add(formatDisplayPath(currentFileRaw, params))
      }
    },
  })

  return {
    lines,
    returnedCount: returnedMatches,
    hasMoreResults,
    byteLimitReached,
    linesTruncated,
    perFileCappedFiles: perFileCappedSet.size,
    oversizedSkippedCount,
    oversizedFiles: [...oversizedFileSet],
  }
}

function finalizeGrepResult(
  outcome: GrepExecutionOutcome,
  meta: {
    outputMode: GrepOutputMode
    literal: boolean
    patterns: readonly string[]
    glob?: string
    type?: string
    includeIgnored: boolean
    limit: number
    maxPerFile: number
    offset: number
    autoRepairedBraces: boolean
    redactSecrets: boolean
  },
) {
  const truncation = truncateHead(outcome.lines.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER })
  const details: GrepToolDetails = {}
  const notices: string[] = []

  if (meta.autoRepairedBraces) {
    notices.push(meta.redactSecrets
      ? 'Auto-escaped literal braces for ripgrep regex'
      : "Auto-escaped unescaped literal '{'/'}' for ripgrep regex")
  }
  if (outcome.oversizedSkippedCount > 0) {
    const fileNote = outcome.oversizedFiles.length > 0 && !meta.redactSecrets
      ? ` (${outcome.oversizedFiles.join(', ')})`
      : ''
    notices.push(`Skipped ${outcome.oversizedSkippedCount} oversized line(s) > 1 MiB${fileNote}`)
  }
  if (outcome.perFileCappedFiles > 0) {
    notices.push(`${outcome.perFileCappedFiles} file(s) capped at ${meta.maxPerFile} matches each; pass maxPerFile=0 or narrow path to see all`)
  }
  if (outcome.hasMoreResults && !outcome.byteLimitReached) {
    details.matchLimitReached = meta.limit
    const unit = meta.outputMode === 'content' ? 'matches' : 'files'
    notices.push(`${meta.limit} ${unit} limit reached. Use offset=${meta.offset + outcome.returnedCount} or refine pattern/path`)
  }
  if (outcome.byteLimitReached || truncation.truncated) {
    details.truncation = truncation
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached. Narrow the search scope or use outputMode="files_with_matches"`)
  }
  if (outcome.linesTruncated) {
    details.linesTruncated = true
    notices.push('Some lines truncated to 500 chars. Use read to see full lines')
  }

  let output = truncation.content
  if (!output) {
    if (outcome.oversizedSkippedCount > 0) {
      output = 'Matched only in oversized line(s) exceeding 1 MiB (likely minified or generated files); narrow path or inspect the file directly.'
    } else if (meta.offset > 0) {
      output = `No matches at offset ${meta.offset}`
    } else {
      output = buildNoMatchesMessage({
        literal: meta.literal,
        patterns: meta.patterns,
        glob: meta.glob,
        type: meta.type,
        includeIgnored: meta.includeIgnored,
        redactSecrets: meta.redactSecrets,
      })
    }
  }
  if (notices.length > 0) output += `\n\n[${notices.join('. ')}]`

  return {
    content: [{ type: 'text' as const, text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  }
}

function resolveGrepPatterns(input: KeikoGrepToolInput): string[] {
  const combined: string[] = []
  if (input.pattern !== undefined) combined.push(input.pattern)
  if (input.patterns !== undefined) combined.push(...input.patterns)
  if (combined.length === 0) {
    throw invalidGrepArgument('Grep requires a non-empty pattern or patterns array.')
  }
  if (combined.length > MAX_PATTERNS_COUNT) {
    throw invalidGrepArgument(`Grep accepts at most ${MAX_PATTERNS_COUNT} patterns per call.`)
  }
  if (combined.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw invalidGrepArgument('Grep pattern entries must be non-empty strings.')
  }
  return combined
}

function formatGrepError(error: unknown, literal: boolean, redactSecrets?: (value: string) => string): unknown {
  const rawMessage = error instanceof Error ? error.message : ''
  const classified = classifyRipgrepArgumentError(rawMessage, literal)
  // 秘密调用下抑制 stderr 诊断详情，避免正则报错拆开秘密值绕过脱敏。
  if (redactSecrets) {
    return Object.assign(new Error(classified
      ? 'Invalid grep arguments; detailed diagnostics are suppressed for secret-bound calls'
      : 'Search failed; detailed diagnostics are suppressed for secret-bound calls'), {
      code: classified ? 'TOOL_ARGUMENT_INVALID' : 'TOOL_EXECUTION_FAILED',
    })
  }
  if (!classified) return error
  return invalidGrepArgument(`${classified.guidance}\n\n${rawMessage}`)
}

function invalidGrepArgument(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'TOOL_ARGUMENT_INVALID' })
}

function formatDisplayPath(rawPath: string, params: Pick<GrepRunParams, 'directory' | 'runCwd' | 'target' | 'redactSecrets'>): string {
  const absolute = path.resolve(params.runCwd, rawPath)
  const displayPath = params.directory
    ? path.relative(params.target, absolute).split(path.sep).join('/')
    : path.basename(absolute)
  return params.redactSecrets ? params.redactSecrets(displayPath) : displayPath
}

function isPathInsideDotGit(target: string): boolean {
  return target.split(path.sep).includes('.git')
}

async function isInsideGitRepository(startDir: string): Promise<boolean> {
  let current = path.resolve(startDir)
  for (;;) {
    try {
      await stat(path.join(current, '.git'))
      return true
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

async function sortFilesByMtimeDesc(
  files: readonly string[],
  directory: string,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const entries = new Array<{ file: string; relative: string; mtimeMs: number }>(files.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(FIND_STAT_CONCURRENCY, files.length) }, async () => {
    while (cursor < files.length) {
      signal?.throwIfAborted()
      const index = cursor++
      const file = files[index]!
      let mtimeMs = 0
      try {
        mtimeMs = (await stat(file)).mtimeMs
      } catch {
        mtimeMs = 0
      }
      entries[index] = {
        file,
        relative: path.relative(directory, file).split(path.sep).join('/'),
        mtimeMs,
      }
    }
  })
  await Promise.all(workers)
  entries.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))
  return entries.map((entry) => entry.file)
}

type ParsedGrepEvent =
  | { type: 'begin'; path: string }
  | { type: 'end' }
  | { type: 'match' | 'context'; path: string; line: number; text: string }

/** 解析 rg JSON 行事件；非 UTF-8 路径或内容按 base64 字段解码。 */
function parseGrepEvent(line: string): ParsedGrepEvent | undefined {
  const event: unknown = JSON.parse(line)
  if (!isRecord(event)) return undefined
  if (event.type === 'begin') {
    const data = event.data
    if (!isRecord(data)) return undefined
    return { type: 'begin', path: decodeText(data.path) }
  }
  if (event.type === 'end') return { type: 'end' }
  if (event.type !== 'match' && event.type !== 'context') return undefined
  const data = event.data
  if (!isRecord(data) || typeof data.line_number !== 'number') throw new Error('Invalid ripgrep line record')
  return { type: event.type, path: decodeText(data.path), line: data.line_number, text: decodeText(data.lines) }
}

function decodeText(value: unknown): string {
  if (isRecord(value)) {
    if (typeof value.text === 'string') return value.text
    if (typeof value.bytes === 'string') return Buffer.from(value.bytes, 'base64').toString('utf8')
  }
  throw new Error('Invalid ripgrep text record')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

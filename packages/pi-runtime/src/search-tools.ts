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

/** 规范化 find 路径模式：Windows 统一为 POSIX 分隔符，并剥离前导 `./` 对齐 Pi 1.6.0+ 语义。 */
export function normalizeFindPattern(pattern: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? pattern.replaceAll('\\', '/') : pattern
  return normalized.replace(/^(?:\.\/)+/, '')
}

/** 保留 Pi 的 find 契约和结果格式，通过公开 operations 接口使用宿主管理的 rg，避免 fd 下载。 */
export function createLocalFindDefinition(cwd: string): ReturnType<typeof createFindToolDefinition> {
  const signals = new AsyncLocalStorage<AbortSignal | undefined>()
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
      const files: string[] = []
      let bytes = 0
      const limit = Math.max(1, Math.floor(options.limit))
      await streamRipgrep([
        '--files', '--null', '--hidden', `--glob=${effectivePattern}`,
        ...options.ignore.map((ignored) => `--glob=!${ignored}`), '.',
      ], directory, signals.getStore(), (file) => {
        const absolute = path.resolve(directory, file)
        files.push(absolute)
        const relative = path.relative(directory, absolute).split(path.sep).join('/')
        bytes += Buffer.byteLength(relative, 'utf8') + (files.length > 1 ? 1 : 0)
        return files.length < limit && bytes <= DEFAULT_MAX_BYTES
      }, '\0')
      return files
    },
  } })
  return {
    ...definition,
    execute: (toolCallId, input, signal, onUpdate, context) => signals.run(signal, async () => {
      signal?.throwIfAborted()
      // Pi 的默认取消会立即拒绝；取消交给 operations，等待 rg 退出后再结束本次调用。
      const result = await definition.execute(toolCallId, input, undefined, onUpdate, context)
      signal?.throwIfAborted()
      return result
    }),
  }
}

/** 保留 Pi grep 契约；秘密调用先脱敏原始路径和行文本，再执行行/字节截断，不回显进程诊断。 */
export function createLocalGrepDefinition(cwd: string, redactSecrets?: (value: string) => string): ReturnType<typeof createGrepToolDefinition> {
  const definition = createGrepToolDefinition(cwd)
  return {
    ...definition,
    execute: async (_toolCallId, input, signal, _onUpdate, context) => {
      signal?.throwIfAborted()
      const target = path.resolve(context?.cwd ?? cwd, input.path || '.')
      const directory = (await stat(target)).isDirectory()
      const limit = Math.max(1, Math.floor(input.limit ?? 100))
      const surrounding = Math.max(0, Math.floor(input.context ?? 0))
      const args = ['--json', '--line-number', '--color=never', '--hidden']
      if (input.ignoreCase) args.push('--ignore-case')
      if (input.literal !== false) args.push('--fixed-strings')
      if (input.glob) args.push('--glob', input.glob)
      if (surrounding > 0) args.push('--context', String(surrounding))
      args.push('--', input.pattern, target)
      const lines: string[] = []
      let bytes = 0
      let matches = 0
      let byteLimitReached = false
      let linesTruncated = false
      await streamRipgrep(args, context?.cwd ?? cwd, signal, (line) => {
        const record = parseGrepRecord(line)
        if (!record) return
        if (record.match && matches >= limit) return false
        if (record.match) matches++
        const absolute = path.resolve(context?.cwd ?? cwd, record.path)
        const displayPath = directory ? path.relative(target, absolute).split(path.sep).join('/') : path.basename(absolute)
        const safePath = redactSecrets ? redactSecrets(displayPath) : displayPath
        const safeText = redactSecrets ? redactSecrets(record.text) : record.text
        const truncated = truncateLine(safeText.replace(/\r?\n$/u, ''))
        linesTruncated ||= truncated.wasTruncated
        const rendered = record.match
          ? `${safePath}:${record.line}: ${truncated.text}`
          : `${safePath}-${record.line}- ${truncated.text}`
        lines.push(rendered)
        bytes += Buffer.byteLength(rendered, 'utf8') + (lines.length > 1 ? 1 : 0)
        byteLimitReached = bytes > DEFAULT_MAX_BYTES
        return !byteLimitReached && (surrounding > 0 || matches < limit)
      }).catch((error: unknown) => {
        // rg 已对 stderr 限长，正则诊断还可能拆开秘密；不能再依赖完整值替换回显。
        if (redactSecrets) {
          signal?.throwIfAborted()
          const invalidRegex = input.literal === false && error instanceof Error && /^(?:rg: )?regex parse error:/u.test(error.message)
          throw Object.assign(new Error(invalidRegex
            ? 'Invalid grep regular expression; detailed diagnostics are suppressed for secret-bound calls'
            : 'Search failed; detailed diagnostics are suppressed for secret-bound calls'), {
            code: invalidRegex ? 'TOOL_ARGUMENT_INVALID' : 'TOOL_EXECUTION_FAILED',
          })
        }
        // 仅归一化 rg 明确报告的正则语法错误；启动、IO 与取消异常原样抛出。
        if (input.literal !== false || !(error instanceof Error) || !/^(?:rg: )?regex parse error:/u.test(error.message)) throw error
        throw Object.assign(new Error(`Invalid grep regular expression. Use literal=true for fixed text or code; for regex, fix the pattern and double backslashes in JSON.\n\n${error.message}`), {
          code: 'TOOL_ARGUMENT_INVALID',
        })
      })
      const truncation = truncateHead(lines.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER })
      const details: GrepToolDetails = {}
      const notices: string[] = []
      if (matches >= limit) {
        details.matchLimitReached = limit
        notices.push(`${limit} matches limit reached. Refine pattern or increase limit`)
      }
      if (byteLimitReached || truncation.truncated) {
        details.truncation = truncation
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached. Narrow the search scope`)
      }
      if (linesTruncated) {
        details.linesTruncated = true
        notices.push('Some lines truncated to 500 chars. Use read to see full lines')
      }
      let output = truncation.content || 'No matches found'
      if (notices.length > 0) output += `\n\n[${notices.join('. ')}]`
      return {
        content: [{ type: 'text', text: output }],
        details: Object.keys(details).length > 0 ? details : undefined,
      }
    },
  }
}

/** 仅接受 rg 的文本行事件；非 UTF-8 路径或内容按 rg JSON 的 base64 字段解码。 */
function parseGrepRecord(line: string): { path: string; line: number; text: string; match: boolean } | undefined {
  const event: unknown = JSON.parse(line)
  if (!isRecord(event) || (event.type !== 'match' && event.type !== 'context')) return undefined
  const data = event.data
  if (!isRecord(data) || typeof data.line_number !== 'number') throw new Error('Invalid ripgrep line record')
  return { path: decodeText(data.path), line: data.line_number, text: decodeText(data.lines), match: event.type === 'match' }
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

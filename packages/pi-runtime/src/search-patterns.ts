const QUANTIFIER_PREFIX = /^\{\d+(?:,\d*)?\}/u
const AMBIGUOUS_QUANTIFIER_PREFIX = /^\{,\d+\}/u
const BRACE_ESCAPE_FOLLOWERS = new Set(['p', 'P', 'x', 'u', 'U'])
const REGEX_LIKE_IN_LITERAL = /(?:^|[^\\])[|]|(?:\.\*|\.\+|\\(?:s|d|w|b|S|D|W))|^\^|\$$/u

/** 规范化 find 路径模式：Windows 统一为 POSIX 分隔符，并剥离前导 `./` 对齐 Pi 1.6.0+ 语义。 */
export function normalizeFindPattern(pattern: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? pattern.replaceAll('\\', '/') : pattern
  return normalized.replace(/^(?:\.\/)+/, '')
}

/** 规范化 grep 的 glob 过滤规则：统一分隔符并保留可选 `!` 取反前缀，同时剥离前导 `./`。 */
export function normalizeGrepGlob(glob: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? glob.replaceAll('\\', '/') : glob
  return normalized.replace(/^(!?)(?:\.\/)+/, '$1')
}

/** 智能大小写判定：不含大写字母时按不区分大小写匹配，含大写字母时精确区分大小写。 */
export function isSmartCaseInsensitive(pattern: string): boolean {
  return pattern === pattern.toLowerCase()
}

/**
 * 跨平台一致的 POSIX glob 匹配（避免 macOS/Windows 下 `path.matchesGlob` 强制忽略大小写导致行为分叉）。
 * 支持 `**`、`*`、`?`、`[...]`（含 `[!...]`）、`{a,b}` 与 `\` 转义。
 */
export function matchPosixGlob(target: string, pattern: string, ignoreCase: boolean): boolean {
  const regex = new RegExp(`^${compilePosixGlobBody(pattern)}$`, ignoreCase ? 'iu' : 'u')
  return regex.test(target)
}

function compilePosixGlobBody(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '\\' && i + 1 < pattern.length) {
      out += escapeRegexChar(pattern[++i]!)
      continue
    }
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (pattern[i + 1] === '*') i++
        if (pattern[i + 1] === '/') {
          i++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      continue
    }
    if (ch === '[') {
      const end = findCharClassEnd(pattern, i)
      if (end !== -1) {
        const inner = pattern.slice(i + 1, end)
        const negated = inner.startsWith('!') || inner.startsWith('^')
        const body = (negated ? inner.slice(1) : inner).replaceAll('\\', '\\\\')
        out += `[${negated ? '^' : ''}${body}]`
        i = end
        continue
      }
      out += '\\['
      continue
    }
    if (ch === '{') {
      const end = findBraceEnd(pattern, i)
      if (end !== -1) {
        const parts = splitTopLevelCommas(pattern.slice(i + 1, end))
        if (parts.length > 1) {
          out += `(?:${parts.map((part) => compilePosixGlobBody(part)).join('|')})`
          i = end
          continue
        }
      }
      out += '\\{'
      continue
    }
    out += escapeRegexChar(ch)
  }
  return out
}

function findCharClassEnd(pattern: string, start: number): number {
  let i = start + 1
  if (pattern[i] === '!' || pattern[i] === '^') i++
  if (pattern[i] === ']') i++
  for (; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++
      continue
    }
    if (pattern[i] === ']') return i
  }
  return -1
}

function findBraceEnd(pattern: string, start: number): number {
  let depth = 0
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++
      continue
    }
    if (pattern[i] === '{') depth++
    else if (pattern[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevelCommas(segment: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (ch === '\\' && i + 1 < segment.length) {
      current += ch + segment[++i]!
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(ch) ? `\\${ch}` : ch
}

/**
 * 面向 Rust `regex` 引擎的保守大括号转义修复：
 * 仅在正则解析失败后调用；保留转义序列、嵌套字符类 `[...]`、Unicode/编码转义（`\p{}`/`\u{}` 等）
 * 及合法量词（`{n}`/`{n,}`/`{n,m}`），将字符类外的非量词裸 `{` / `}` 转义为字面量。
 * 疑似误写量词 `{,n}` 保持原样，不静默改变其语法错误语义。
 */
export function repairRustRegexPattern(pattern: string): { repaired: string; changed: boolean } {
  let out = ''
  let changed = false
  const charClassStarts: number[] = []

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!

    if (ch === '\\') {
      if (i + 1 >= pattern.length) {
        out += ch
        continue
      }
      const next = pattern[i + 1]!
      if (BRACE_ESCAPE_FOLLOWERS.has(next) && pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3)
        if (close !== -1) {
          out += pattern.slice(i, close + 1)
          i = close
          continue
        }
      }
      out += ch + next
      i += 1
      continue
    }

    if (ch === '[') {
      if (charClassStarts.length > 0 && pattern[i + 1] === ':') {
        const posixEnd = pattern.indexOf(':]', i + 2)
        if (posixEnd !== -1) {
          out += pattern.slice(i, posixEnd + 2)
          i = posixEnd + 1
          continue
        }
      }
      const start = pattern[i + 1] === '^' ? i + 2 : i + 1
      charClassStarts.push(start)
      out += ch
      continue
    }

    if (ch === ']' && charClassStarts.length > 0) {
      const start = charClassStarts[charClassStarts.length - 1]!
      if (i > start) charClassStarts.pop()
      out += ch
      continue
    }

    if (charClassStarts.length > 0) {
      out += ch
      continue
    }

    if (ch === '{') {
      const remainder = pattern.slice(i)
      const quantifier = QUANTIFIER_PREFIX.exec(remainder)
      if (quantifier) {
        out += quantifier[0]
        i += quantifier[0].length - 1
        continue
      }
      const ambiguous = AMBIGUOUS_QUANTIFIER_PREFIX.exec(remainder)
      if (ambiguous) {
        out += ambiguous[0]
        i += ambiguous[0].length - 1
        continue
      }
      out += '\\{'
      changed = true
      continue
    }

    if (ch === '}') {
      out += '\\}'
      changed = true
      continue
    }

    out += ch
  }

  return { repaired: out, changed }
}

/** 判断任一模式是否需要 rg 开启 `--multiline`（包含物理换行或非字面量模式含未转义 `\n`）。 */
export function needsMultilineMode(patterns: readonly string[], literal: boolean): boolean {
  if (patterns.some((pattern) => pattern.includes('\n'))) return true
  if (!literal && patterns.some((pattern) => /(?:^|[^\\])(?:\\\\)*\\n/u.test(pattern))) return true
  return false
}

/** 识别 rg 报告的参数类语法错误并生成精准修复指引；非参数错误返回 undefined 以便原样抛出。 */
export function classifyRipgrepArgumentError(
  message: string,
  literal: boolean,
): { kind: 'regex' | 'glob' | 'type'; guidance: string } | undefined {
  if (!literal && (/^(?:rg: )?regex parse error:/u.test(message) || /^(?:rg: )?the literal '\\n' is not allowed/u.test(message))) {
    if (/look-around|look-ahead|look-behind|backreferences/iu.test(message)) {
      return {
        kind: 'regex',
        guidance: 'Invalid grep regular expression: ripgrep (Rust regex) does not support look-around or backreferences. Simplify the pattern, use literal=true, or split into multiple searches.',
      }
    }
    return {
      kind: 'regex',
      guidance: 'Invalid grep regular expression. Use literal=true (or patterns with literal=true) for fixed text/code snippets; for regex, escape metacharacters like \\{ \\( \\[ and double backslashes in JSON.',
    }
  }
  if (/^(?:rg: )?error parsing glob/u.test(message)) {
    return {
      kind: 'glob',
      guidance: "Invalid grep glob pattern. Check glob syntax (e.g. 'src/**/*.ts' or '!dist/**') and retry.",
    }
  }
  if (/^(?:rg: )?unrecognized file type:/u.test(message)) {
    return {
      kind: 'type',
      guidance: "Unrecognized grep file type. Use a standard ripgrep type (e.g. 'ts', 'js', 'py', 'rust', 'md') or filter with glob instead.",
    }
  }
  return undefined
}

/** 构造 0 命中时的可行动提示；秘密调用不附带可能暴露模式的诊断线索。 */
export function buildNoMatchesMessage(options: {
  literal: boolean
  patterns: readonly string[]
  glob?: string
  type?: string
  includeIgnored: boolean
  redactSecrets: boolean
}): string {
  if (options.redactSecrets) return 'No matches found'
  const hints: string[] = []
  if (options.literal && options.patterns.some((pattern) => REGEX_LIKE_IN_LITERAL.test(pattern))) {
    hints.push('Searched as literal text (literal=true), but the pattern looks like a regex; omit literal or set literal=false for regex matching')
  }
  const filters = [options.glob ? 'glob' : '', options.type ? 'type' : ''].filter(Boolean)
  if (filters.length > 0) {
    hints.push(`File filter (${filters.join('/')}) was applied; widen or omit it if matching files may be excluded`)
  }
  if (!options.includeIgnored) {
    hints.push('Files ignored by .gitignore were skipped; pass includeIgnored=true to include ignored files')
  }
  return hints.length > 0 ? `No matches found\n\n[${hints.join('. ')}]` : 'No matches found'
}

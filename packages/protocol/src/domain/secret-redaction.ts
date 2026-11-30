/** 合并原文与 JSON 转义解码视图中的秘密命中，映射回原始区间后统一替换；忽略空秘密。 */
export function redactSecretText(value: string, secrets: readonly string[], replacement = '[REDACTED]'): string {
  return redactSecretTextParts([value], secrets, replacement)[0]!
}

/** 合并原文、整段解码及各块独立解码后联合视图的命中，再映射回各块；保留块数、顺序和未命中文本。 */
export function redactSecretTextParts(values: readonly string[], secrets: readonly string[], replacement = '[REDACTED]'): string[] {
  if (!secrets.some((secret) => secret.length > 0)) return [...values]
  const ranges = secretMatchRanges(values, secrets)
  if (ranges.length === 0) return [...values]

  let offset = 0
  let rangeIndex = 0
  return values.map((value) => {
    const start = offset
    const end = offset += value.length
    if (value.length === 0) return value
    const chunks: string[] = []
    let cursor = 0
    while (rangeIndex < ranges.length) {
      const range = ranges[rangeIndex]!
      if (range.start >= end) break
      if (range.end <= start) { rangeIndex += 1; continue }
      const localStart = Math.max(start, range.start) - start
      const localEnd = Math.min(end, range.end) - start
      chunks.push(value.slice(cursor, localStart), replacement)
      cursor = localEnd
      if (range.end > end) break
      rangeIndex += 1
    }
    chunks.push(value.slice(cursor))
    return chunks.join('')
  })
}

/** 在不可变原文及两种单层解码视图中收集命中，统一合并相交或相邻区间；替换标记不参与匹配。 */
function secretMatchRanges(values: readonly string[], secrets: readonly string[]): { start: number; end: number }[] {
  const value = values.join('')
  const variants = secretVariants(secrets)
  const matches: { ends?: Uint32Array } = {}
  const recordMatch = (start: number, end: number): boolean => {
    if (start === 0 && end === value.length) return true
    // 每个起点只记录最远终点，避免为每次重复命中分配区间对象。
    const ends = matches.ends ??= new Uint32Array(value.length)
    ends[start] = Math.max(ends[start]!, end)
    return false
  }
  if (visitSecretMatches(value, variants, recordMatch)) return [{ start: 0, end: value.length }]
  if (values.length > 1) {
    const decoded = decodeJsonEscapeParts(values)
    // 独立解码后直接联合匹配，不再次解码；该视图同时保留块内命中和跨块命中。
    if (decoded && visitTextMatches(decoded.value, variants, (start, end) =>
      recordMatch(decoded.rawOffsets[start]!, decoded.rawOffsets[end]!))) {
      return [{ start: 0, end: value.length }]
    }
  }
  const matchEnds = matches.ends
  if (!matchEnds) return []

  const ranges: { start: number; end: number }[] = []
  for (let start = 0; start < value.length;) {
    let end = matchEnds[start]!
    if (end === 0) { start += 1; continue }
    // 跨块映射之前合并区间，避免交叉重叠、自重叠命中留下秘密片段。
    for (let next = start + 1; next <= end && next < value.length; next += 1) {
      end = Math.max(end, matchEnds[next]!)
    }
    ranges.push({ start, end })
    start = end
  }
  return ranges
}

/** 与脱敏共用原文、JSON 转义解码及区间匹配规则，避免检测漏过后直接投影原始内容。 */
export function containsSecretValue(value: string, secrets: readonly string[]): boolean {
  return visitSecretMatches(value, secretVariants(secrets), () => true)
}

/** 先检查原文，再检查单层 JSON 字符转义；访问器返回 true 时提前结束，区间始终指向原文。 */
function visitSecretMatches(
  value: string,
  variants: readonly string[],
  visit: (start: number, end: number) => boolean,
): boolean {
  if (value.length === 0 || variants.length === 0) return false
  if (visitTextMatches(value, variants, visit)) return true
  const decoded = decodeJsonEscapes(value)
  return decoded !== undefined && visitTextMatches(decoded.value, variants, (start, end) =>
    visit(decoded.rawOffsets[start]!, decoded.rawOffsets[end]!))
}

/** 在不可变文本上用前缀表收集全部重叠命中；访问器决定是否提前结束。 */
function visitTextMatches(
  value: string,
  variants: readonly string[],
  visit: (start: number, end: number) => boolean,
): boolean {
  for (const secret of variants) {
    const first = value.indexOf(secret)
    if (first < 0) continue
    if (visit(first, first + secret.length)) return true
    const prefixes = prefixLengths(secret)
    let matched = prefixes[secret.length - 1]!
    for (let index = first + secret.length; index < value.length; index += 1) {
      while (matched > 0 && value[index] !== secret[matched]) matched = prefixes[matched - 1]!
      if (value[index] === secret[matched]) matched += 1
      if (matched === secret.length) {
        if (visit(index + 1 - secret.length, index + 1)) return true
        matched = prefixes[matched - 1]!
      }
    }
  }
  return false
}

const JSON_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', '\\': '\\', '/': '/',
  b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
}

/** 各块只独立解码一层后拼接，记录到联合原文的 UTF-16 边界映射；无有效转义时不分配映射。 */
function decodeJsonEscapeParts(values: readonly string[]): { value: string; rawOffsets: Uint32Array } | undefined {
  const rawLength = values.reduce((length, value) => length + value.length, 0)
  const parts: string[] = []
  let rawOffsets: Uint32Array | undefined
  let rawOffset = 0
  let decodedOffset = 0
  for (const value of values) {
    const decoded = decodeJsonEscapes(value)
    const part = decoded?.value ?? value
    if (decoded && !rawOffsets) {
      rawOffsets = new Uint32Array(rawLength + 1)
      // 首次有效转义之前的块均保持原文，之前所有 UTF-16 边界使用恒等映射。
      for (let index = 0; index < rawOffset; index += 1) rawOffsets[index] = index
    }
    if (rawOffsets) {
      for (let index = 0; index < part.length; index += 1) {
        rawOffsets[decodedOffset + index] = rawOffset + (decoded ? decoded.rawOffsets[index]! : index)
      }
    }
    parts.push(part)
    rawOffset += value.length
    decodedOffset += part.length
  }
  if (!rawOffsets) return undefined
  rawOffsets[decodedOffset] = rawOffset
  return { value: parts.join(''), rawOffsets }
}

/** 解码有效 JSON 字符转义并记录每个 UTF-16 边界的原文偏移；无效转义按原文保留。 */
function decodeJsonEscapes(value: string): { value: string; rawOffsets: Uint32Array } | undefined {
  const escapes = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g
  let match = escapes.exec(value)
  if (!match) return undefined
  const chunks: string[] = []
  const rawOffsets = new Uint32Array(value.length + 1)
  let rawCursor = 0
  let decodedCursor = 0
  const copyUntil = (end: number) => {
    if (rawCursor === end) return
    chunks.push(value.slice(rawCursor, end))
    while (rawCursor < end) rawOffsets[decodedCursor++] = rawCursor++
  }
  do {
    copyUntil(match.index)
    const escape = match[0]
    rawOffsets[decodedCursor++] = match.index
    chunks.push(escape[1] === 'u'
      ? String.fromCharCode(Number.parseInt(escape.slice(2), 16))
      : JSON_SIMPLE_ESCAPES[escape[1]!]!)
    rawCursor = match.index + escape.length
    match = escapes.exec(value)
  } while (match)
  copyUntil(value.length)
  rawOffsets[decodedCursor] = value.length
  return { value: chunks.join(''), rawOffsets }
}

/** 记录每个前缀末尾的最长相同真前后缀长度，匹配完成后保留可能继续重叠的部分。 */
function prefixLengths(value: string): Uint32Array {
  const prefixes = new Uint32Array(value.length)
  let matched = 0
  for (let index = 1; index < value.length; index += 1) {
    while (matched > 0 && value[index] !== value[matched]) matched = prefixes[matched - 1]!
    if (value[index] === value[matched]) matched += 1
    prefixes[index] = matched
  }
  return prefixes
}

/** 保留完整秘密、非空行和既有 JSON.stringify 形式，避免原文中的字面反斜杠被解码后漏配。 */
function secretVariants(secrets: readonly string[]): readonly string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0)
    .flatMap((secret) => [secret, ...secret.split(/\r\n|\r|\n/u)])
    .filter((secret) => secret.length > 0)
    .flatMap((secret) => [secret, JSON.stringify(secret)?.slice(1, -1) ?? secret]))]
}

import type { EditToolInput } from '@earendil-works/pi-coding-agent'

type TextEdit = EditToolInput['edits'][number]
type Replacement = { editIndex: number; index: number; length: number; newText: string }

/** 统一换行用于匹配；调用方负责恢复 BOM 和原文件的换行风格。 */
export function normalizeEditLines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** 保留 Pi 1.2 的容错归一化规则，且只在没有精确候选时进入该空间。 */
function normalizeFuzzy(text: string): string {
  return text.normalize('NFKC').split('\n').map((line) => line.trimEnd()).join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
}

/** 对同一原文完成整批唯一性和重叠检查后才生成结果；错误消息仅包含位置，不包含文件正文。 */
export function applyUniqueEdits(content: string, edits: TextEdit[], file: string): string {
  const normalized = edits.map((edit) => ({ oldText: normalizeEditLines(edit.oldText), newText: normalizeEditLines(edit.newText) }))
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i].oldText.length === 0) {
      throw new Error(`${normalized.length === 1 ? 'oldText' : `edits[${i}].oldText`} must not be empty in ${file}.`)
    }
  }
  // 与既有编辑版本保持一致：任一项需要容错时，整批在同一归一化空间匹配。
  const fuzzy = normalized.some((edit) => !content.includes(edit.oldText) && normalizeFuzzy(content).includes(normalizeFuzzy(edit.oldText)))
  const base = fuzzy ? normalizeFuzzy(content) : content
  const replacements: Replacement[] = normalized.map((edit, editIndex) => {
    const target = normalized.length === 1 ? 'oldText' : `edits[${editIndex}].oldText`
    const searchText = base.includes(edit.oldText) ? edit.oldText : normalizeFuzzy(edit.oldText)
    const searchContent = base.includes(edit.oldText) ? base : normalizeFuzzy(base)
    const index = searchText.length > 0 ? searchContent.indexOf(searchText) : -1
    if (index === -1) {
      throw matchError('EDIT_TEXT_NOT_FOUND', `Could not find ${target} in ${file}. No edits were applied. Read the relevant section again and use its current text, including whitespace and newlines.`)
    }
    const occurrences = findOccurrences(searchContent, searchText)
    if (occurrences.count > 1) {
      const more = occurrences.count > occurrences.lines.length ? ' (first 8 candidates)' : ''
      throw matchError('EDIT_TEXT_AMBIGUOUS', `Found ${occurrences.count} occurrences of ${target} in ${file}. Candidate start lines: ${occurrences.lines.join(', ')}${more}. No edits were applied. Read these sections and include enough distinguishing context to make oldText unique; do not retry the same arguments.`)
    }
    return { editIndex, index, length: searchText.length, newText: edit.newText }
  }).sort((a, b) => a.index - b.index)
  for (let i = 1; i < replacements.length; i++) {
    const previous = replacements[i - 1]
    const current = replacements[i]
    if (previous.index + previous.length > current.index) {
      throw matchError('EDIT_RANGES_OVERLAP', `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${file}. No edits were applied. Merge them into one edit or target disjoint regions.`)
    }
  }
  const result = fuzzy ? preserveUnchangedLines(content, base, replacements) : replaceRanges(base, replacements)
  if (result === content) throw new Error(`No changes made to ${file}. The replacements produced identical content.`)
  return result
}

/** 重叠候选也计数；最多保留前八个起始行号，避免错误输出随文件大小增长。 */
function findOccurrences(content: string, text: string): { count: number; lines: number[] } {
  let count = 0
  let offset = 0
  let scanned = 0
  let line = 1
  const lines: number[] = []
  while (offset <= content.length - text.length) {
    const index = content.indexOf(text, offset)
    if (index === -1) break
    count++
    if (lines.length < 8) {
      for (let cursor = scanned; cursor < index; cursor++) if (content[cursor] === '\n') line++
      scanned = index
      lines.push(line)
    }
    offset = index + 1
  }
  return { count, lines }
}

/** 按逆序替换，保证所有偏移始终指向同一原文。 */
function replaceRanges(content: string, replacements: Replacement[], offset = 0): string {
  let result = content
  for (let i = replacements.length - 1; i >= 0; i--) {
    const replacement = replacements[i]
    const index = replacement.index - offset
    result = result.slice(0, index) + replacement.newText + result.slice(index + replacement.length)
  }
  return result
}

/** 容错只重写实际触及的行；其余行保留原有空格和 Unicode，避免归一化污染文件其他区段。 */
function preserveUnchangedLines(original: string, base: string, replacements: Replacement[]): string {
  const originalLines = original.match(/[^\n]*\n|[^\n]+/g) ?? []
  let offset = 0
  const spans = (base.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
    const start = offset
    offset += line.length
    return { start, end: offset }
  })
  if (originalLines.length !== spans.length) throw new Error('Cannot preserve unchanged lines because the base content has a different line count.')
  const groups: Array<{ start: number; end: number; replacements: Replacement[] }> = []
  for (const replacement of replacements) {
    const start = spans.findIndex((span) => replacement.index >= span.start && replacement.index < span.end)
    let end = start
    while (end >= 0 && end < spans.length && spans[end].end < replacement.index + replacement.length) end++
    if (start === -1 || end >= spans.length) throw new Error('Replacement range is outside the base content.')
    const current = groups[groups.length - 1]
    if (current && start < current.end) {
      current.end = Math.max(current.end, end + 1)
      current.replacements.push(replacement)
    } else groups.push({ start, end: end + 1, replacements: [replacement] })
  }
  let originalLine = 0
  let result = ''
  for (const group of groups) {
    result += originalLines.slice(originalLine, group.start).join('')
    const start = spans[group.start].start
    result += replaceRanges(base.slice(start, spans[group.end - 1].end), group.replacements, start)
    originalLine = group.end
  }
  return result + originalLines.slice(originalLine).join('')
}

function matchError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

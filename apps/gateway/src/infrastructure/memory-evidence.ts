import type { MemoryEvidence } from '@keiko/protocol'

/** 只解析明确的 Markdown 标签；自然语言时效不推断为宿主确认的期限。 */
export function parseMemoryEvidence(content: string, path: string, now = new Date()): MemoryEvidence[] {
  let startLine = 1
  return content.split(/(?=^##?\s)/mu).filter((part) => part.trim()).map((part) => {
    const line = startLine; startLine += (part.match(/\n/g) ?? []).length
    const field = (name: string) => part.match(new RegExp(`^${name}[：:]\\s*(.+)$`, 'mu'))?.[1]?.trim() ?? null
    const date = (value: string | null) => value && /^\d{4}-\d{2}-\d{2}(?:T[^\s]+)?$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10) ? value : null
    const type = field('类型')
    const confirmedAt = date(field('确认时间'))
    const validUntil = date(field('有效至') ?? field('失效时间'))
    const historical = (path.startsWith('memory/archive/') || /^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(path)) || /^状态[：:]\s*(已取代|已失效|historical)/mu.test(part)
    return {
      startLine: line, title: part.match(/^#{1,2}\s+(.+)$/mu)?.[1] ?? '未命名段落', content: part,
      type: type && ['fact', 'preference', 'decision', 'commitment'].includes(type) ? type as MemoryEvidence['type'] : null,
      eventTime: date(field('事件时间')), confirmedAt, validUntil,
      applicability: field('适用'),
      status: validUntil && Date.parse(validUntil) <= now.getTime() ? 'expired' : historical ? 'historical' : confirmedAt ? 'current' : 'uncertain',
      references: [...new Set(part.match(/keiko-history:v1:[A-Za-z0-9_-]+/g) ?? [])],
    }
  })
}

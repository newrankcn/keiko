import { parseContentReferences, type CommandSpan, type ContentReference } from '@keiko/protocol/domain'

/** 方案标题仅供当前页面的草稿展示，不属于消息协议。 */
export interface DraftReference extends ContentReference { planTitle?: string }

/** 只复制协议字段，省略空白批注；保留完整原文和非空批注，超限时不修改草稿。 */
export function prepareDraftReferences(references: readonly DraftReference[] = [], input?: string, tags?: readonly CommandSpan[]): readonly ContentReference[] {
  return parseContentReferences(references.map(({ id, content, comment, offset }) => ({
    id, content, comment: comment?.trim() ? comment : undefined, offset,
  })), input, tags)
}

/** 只替换仍在草稿中且文字已变化的条目，保留原文与未修改条目的身份。 */
export function updateReferenceComment(references: readonly DraftReference[], id: string, comment: string): readonly DraftReference[] {
  const index = references.findIndex((reference) => reference.id === id)
  if (index < 0 || references[index].comment === comment) return references
  const next = [...references]
  next[index] = { ...next[index], comment }
  return next
}

import { parseContentReferences, type ContentReference } from '@keiko/protocol/domain'

/** 生成通过协议校验的提交副本。空白批注视为未填写，其余原样保留；超限时不修改草稿。 */
export function prepareDraftReferences(references: readonly ContentReference[] = []): readonly ContentReference[] {
  return parseContentReferences(references.map((reference) =>
    reference.comment !== undefined && !reference.comment.trim() ? { ...reference, comment: undefined } : reference))
}

/** 只替换仍在草稿中且文字已变化的条目，保留原文与未修改条目的身份。 */
export function updateReferenceComment(references: readonly ContentReference[], id: string, comment: string): readonly ContentReference[] {
  const index = references.findIndex((reference) => reference.id === id)
  if (index < 0 || references[index].comment === comment) return references
  const next = [...references]
  next[index] = { ...next[index], comment }
  return next
}

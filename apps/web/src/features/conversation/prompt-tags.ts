import { EditorSelection, EditorState, StateEffect, StateField, type ChangeDesc } from '@codemirror/state'
import { invertedEffects, isolateHistory } from '@codemirror/commands'
import { MAX_COMMAND_SPANS, parseCommandToken, type CommandSpan } from '@keiko/protocol/domain'

import type { PromptTag } from '../../models/conversation/prompt-draft-store.js'

/** 在光标左侧查找当前词；右侧路径检查只影响菜单，不扩大替换范围。 */
export function findCommand(value: string, start: number, end: number, tags: readonly CommandSpan[]) {
  if (start !== end) return null
  let left = 0, right = value.length
  for (const tag of tags) {
    if (tag.end <= start) left = tag.end
    else if (tag.start < start) return null
    else { right = tag.start; break }
  }
  const word = value.slice(left, start).match(/(?:^|\s)(\/[^\s/]*)$/u)?.[1]
  if (!word || /^[^\s]*\//u.test(value.slice(start, right))) return null
  return { start: start - word.length, end: start, query: word.slice(1), value }
}

/** 仅在标签边界外插入；相邻文字的修改不改变标签本身。 */
function mapTags(tags: readonly PromptTag[], changes: ChangeDesc) {
  return tags.flatMap((tag) => {
    const start = changes.mapPos(tag.start, 1), end = changes.mapPos(tag.end, -1)
    return start < end ? [{ ...tag, start, end }] : []
  })
}

const replaceTags = StateEffect.define<readonly PromptTag[]>({ map: mapTags })
export const promptTags = StateField.define<readonly PromptTag[]>({
  create: () => [],
  update(tags, tr) {
    // 连续删除合并为一次撤销时，逆操作按新到旧排列；最后一份快照才包含最初的全部标签。
    for (let i = tr.effects.length - 1; i >= 0; i--) {
      const effect = tr.effects[i]!
      if (effect.is(replaceTags)) return effect.value
    }
    return tr.docChanged && tags.length ? mapTags(tags, tr.changes) : tags
  },
})

/** 保护输入法、鼠标和程序化选区；普通删除由 CodeMirror 的 atomicRanges 扩展为整枚。 */
export const promptTagRules = [
  promptTags,
  invertedEffects.of((tr) => {
    const before = tr.startState.field(promptTags)
    return tr.effects.some((effect) => effect.is(replaceTags)) || before.length !== tr.state.field(promptTags).length
      ? [replaceTags.of(before)] : []
  }),
  EditorState.transactionFilter.of((tr) => {
    const tags = tr.startState.field(promptTags)
    if (!tags.length) return tr
    let partial = false
    tr.changes.iterChangedRanges((from, to) => {
      if (tags.some((tag) => (tag.start < from && from < tag.end) || (tag.start < to && to < tag.end))) partial = true
    })
    if (partial) return []
    if (!tr.selection) return tr
    const range = tr.selection.main
    const next = tr.state.field(promptTags)
    const snap = (pos: number, side: number) => {
      const tag = next.find((item) => item.start < pos && pos < item.end)
      if (!tag) return pos
      return side < 0 || (!side && pos - tag.start < tag.end - pos) ? tag.start : tag.end
    }
    const direction = Math.sign(range.anchor - range.head)
    const anchor = snap(range.anchor, direction), head = snap(range.head, -direction)
    return anchor === range.anchor && head === range.head ? tr : [tr, { selection: EditorSelection.single(anchor, head), sequential: true }]
  }),
]

/** 候选确认只修改指定区间，连同光标、标签及独立撤销边界一次提交。 */
export function tagTransaction(state: EditorState, from: number, to: number, token: string, description?: string) {
  parseCommandToken(token)
  const changes = state.changes({ from, to, insert: token })
  const tags = mapTags(state.field(promptTags), changes)
  if (tags.length >= MAX_COMMAND_SPANS) return null
  const end = from + token.length
  const tag = { start: from, end, description }
  return state.update({ changes, selection: { anchor: end }, effects: replaceTags.of([...tags, tag].sort((a, b) => a.start - b.start)),
    annotations: isolateHistory.of('full'), scrollIntoView: true, userEvent: 'input.complete' })
}

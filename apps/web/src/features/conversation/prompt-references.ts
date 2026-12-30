import { EditorSelection, Facet, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension, type StateCommand, type TransactionSpec } from '@codemirror/state'
import { invertedEffects, isolateHistory } from '@codemirror/commands'
import { Decoration, EditorView, WidgetType, drawSelection } from '@codemirror/view'
import type { DraftReference } from '../../models/conversation/content-reference-draft.js'
import type { PromptTag } from '../../models/conversation/prompt-draft-store.js'

/** 锚点留在新输入左边。局部删除跨过锚点时按原顺序收拢，不丢失引用。 */
function mapReferences(references: readonly DraftReference[], changes: ChangeDesc) {
  if (!references.length || changes.empty) return references
  let moved = false
  const next = references.map((reference) => {
    if (reference.offset === undefined) return reference
    const offset = changes.mapPos(reference.offset, -1)
    if (offset === reference.offset) return reference
    moved = true
    return { ...reference, offset }
  })
  return moved ? next : references
}

const replaceReferences = StateEffect.define<readonly DraftReference[]>({ map: mapReferences })

/** 提交期间正文仍可编辑，但不能连带删除锁定的引用。 */
export const referencesLocked = Facet.define<boolean, boolean>({ combine: (values) => values.includes(true) })

// 纯引用没有正文字符，选区始终为 0..0。只有显式全选才将这个光标视为选区。
const referenceOnlySelection = StateField.define<boolean>({
  create: () => false,
  update(selected, tr) {
    if (tr.selection) return tr.isUserEvent('select.references')
    return selected && !tr.docChanged && !tr.effects.some((effect) => effect.is(replaceReferences))
  },
})

/** 有正文时沿用编辑器原生全选，兼容正向、反向选区及系统菜单。 */
function allSelected(state: EditorState) {
  const { empty, from, to } = state.selection.main
  return empty ? state.field(referenceOnlySelection) : from === 0 && to === state.doc.length
}

/** 只有引用时补足 Mod-A 的选区；普通文档继续由 CodeMirror 处理。 */
export const selectReferenceOnly: StateCommand = ({ state, dispatch }) => {
  if (state.doc.length || !state.field(promptReferences).length || state.readOnly || state.facet(referencesLocked)) return false
  dispatch(state.update({ selection: { anchor: 0 }, userEvent: 'select.references' }))
  return true
}

/** 失焦、点击或移动光标时取消纯引用的全选意图，避免下一次退格误清空。 */
export const clearReferenceSelection: StateCommand = ({ state, dispatch }) => {
  if (!state.field(referenceOnlySelection)) return false
  dispatch(state.update({ selection: { anchor: 0 } }))
  return true
}

/** 引用与命令共享原文坐标。合并的撤销事务按逆序带回快照，以最早的快照为准。 */
export const promptReferences = StateField.define<readonly DraftReference[]>({
  create: () => [],
  update(references, tr) {
    for (let i = tr.effects.length - 1; i >= 0; i--) {
      const effect = tr.effects[i]!
      if (effect.is(replaceReferences)) return effect.value
    }
    const state = tr.startState
    if (references.length && tr.docChanged && !state.readOnly && !state.facet(referencesLocked) && allSelected(state)) {
      // 全选删除或覆盖时连同首尾的零宽组件一起移除；只删掉最后一个正文字符不算全选。
      let replacedAll = false
      tr.changes.iterChangedRanges((from, to) => { if (from === 0 && to === state.doc.length) replacedAll = true })
      if (replacedAll) return []
    }
    return mapReferences(references, tr.changes)
  },
  provide: (field) => [
    referenceOnlySelection,
    EditorView.contentAttributes.compute(['selection', referenceOnlySelection, field, referencesLocked], (state) => ({
      class: state.field(field).length && !state.facet(referencesLocked) && allSelected(state) ? 'cm-references-selected' : '',
    })),
    invertedEffects.of((tr) => {
      const before = tr.startState.field(field)
      // 多个位置经删除可能映射到同一点，单靠逆向 mapPos 无法还原。
      return tr.effects.some((effect) => effect.is(replaceReferences)) || (tr.docChanged && before.length)
        ? [replaceReferences.of(before)] : []
    }),
  ],
})

/** 加入、批注或移除各占一个撤销步骤，不把展示字符插进文档。 */
export function referenceChange(references: readonly DraftReference[]): TransactionSpec {
  return { effects: replaceReferences.of(references), annotations: isolateHistory.of('full'), scrollIntoView: true }
}

/** 纯引用全选时两种删除键都清空；普通退格只移除左侧一条，正文选区交还编辑器。 */
export function deleteReference(state: EditorState, direction: 'backward' | 'forward'): TransactionSpec | null {
  const { empty, head } = state.selection.main
  if (!empty || state.readOnly || state.facet(referencesLocked)) return null
  if (state.field(referenceOnlySelection)) return referenceChange([])
  if (direction === 'forward') return null
  const references = state.field(promptReferences)
  for (let i = references.length - 1; i >= 0; i--) {
    if ((references[i].offset ?? 0) === head) return referenceChange(references.filter((_, index) => index !== i))
  }
  return null
}

/** 仅作为 / 和 @ 候选的分词边界，零宽引用不会作为命令传给提交逻辑。 */
export function promptMenuBoundaries(tags: readonly PromptTag[], references: readonly DraftReference[]): readonly PromptTag[] {
  if (!references.length) return tags
  const anchors = references.map(({ offset = 0 }) => ({ start: offset, end: offset }))
  return [...tags, ...anchors].sort((a, b) => a.start - b.start || a.end - b.end)
}

/** 只接收当前编辑器内可编辑的文本节点。由 CodeMirror 换算偏移，不能把摘录和批注文字计入正文。 */
function bodyPosition(view: EditorView, { clientX: x, clientY: y }: MouseEvent) {
  const { contentDOM } = view
  const doc = contentDOM.ownerDocument
  const caret = doc.caretPositionFromPoint?.(x, y)
  const range = caret ? null : doc.caretRangeFromPoint?.(x, y)
  const node = caret?.offsetNode ?? range?.startContainer
  const offset = caret?.offset ?? range?.startOffset
  if (node?.nodeType !== 3 || offset === undefined || !contentDOM.contains(node) || !node.parentElement?.isContentEditable) return null
  return view.posAtDOM(node, offset)
}

const nativeSelection: Extension = []
const annotatedSelection: Extension = [
  // 原生光标在不可编辑的行内组件旁可能不可见，让光标和插入点都使用编辑器选区。
  drawSelection({ drawRangeCursor: false }),
  EditorView.theme({
    '.cm-cursor': { borderLeftColor: 'var(--foreground)' },
    '.cm-selectionBackground': { backgroundColor: 'color-mix(in srgb, Highlight 35%, transparent) !important' },
    // 只读批注不接管鼠标选区，摘录按钮仍可打开原文。
    '.cm-reference': { pointerEvents: 'none', userSelect: 'none' },
    '.cm-reference button': { pointerEvents: 'auto' },
  }),
  EditorView.mouseSelectionStyle.of((view, event) => {
    if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
        view.state.readOnly || view.compositionStarted) return null
    const pos = bodyPosition(view, event)
    if (pos === null || !view.state.field(promptReferences).some(({ offset = 0, comment }) => offset <= pos && comment?.trim())) return null
    // 与 CodeMirror 默认手势用相同的坐标精度，位置一致时保留其换行侧和双向文本处理。
    if (view.posAtCoords({ x: event.clientX, y: event.clientY }, false) === pos) return null
    let anchor = pos
    return {
      get(current) {
        const head = current === event ? anchor : bodyPosition(view, current) ?? view.posAtCoords({ x: current.clientX, y: current.clientY }, false)
        return EditorSelection.single(anchor, head)
      },
      update({ docChanged, changes }) { if (docChanged) anchor = changes.mapPos(anchor) },
    }
  }),
]

/** 只有带批注的草稿需要校正点击位置；返回稳定扩展，正文输入时不重配编辑器。 */
export function referenceSelection(references: readonly DraftReference[]): Extension {
  return references.some(({ comment }) => comment?.trim()) ? annotatedSelection : nativeSelection
}

/** CodeMirror 负责位置，React 在独立挂载点中管理摘录、批注和弹窗。 */
class ReferenceWidget extends WidgetType {
  constructor(readonly host: HTMLSpanElement, readonly reference: DraftReference) { super() }
  get lineBreaks() {
    const { comment } = this.reference
    return comment?.trim() ? (comment.match(/\r\n?|\n/g)?.length ?? 0) : 0
  }
  eq(other: ReferenceWidget) {
    // 即使换行数相同，批注宽度变化也需要重新测量后面的光标；仅移动锚点则复用组件。
    return this.host === other.host && this.reference.content === other.reference.content &&
      this.reference.comment === other.reference.comment && this.reference.planTitle === other.reference.planTitle
  }
  toDOM() {
    this.host.className = 'cm-reference'
    return this.host
  }
}

/** 在文档变更的同一事务中移动组件，不等 React 回显旧位置；相同位置全部排在光标前。 */
export function referenceDecorations(hostAt: (index: number) => HTMLSpanElement) {
  return EditorView.decorations.compute([promptReferences], (state) => {
    const references = state.field(promptReferences)
    return Decoration.set(references.map((reference, index) => Decoration.widget({
      widget: new ReferenceWidget(hostAt(index), reference),
      side: index - references.length,
    }).range(reference.offset ?? 0)))
  })
}

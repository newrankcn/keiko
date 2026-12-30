import { EditorState, type Transaction } from '@codemirror/state'
import { deleteCharBackward, deleteCharForward, history, redo, selectAll, undo } from '@codemirror/commands'
import { EditorView, getDrawSelectionConfig } from '@codemirror/view'
import type { ContentReference, Message, Run, Session, SessionInputSnapshot } from '@keiko/protocol/domain'
import { projectConversationRun, reduceConversationEvent, type ConversationRunView } from '@keiko/protocol/gateway'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InlineReference, UserMessageContent } from '../src/features/conversation/ContentReferences.js'
import { ConversationRun } from '../src/features/conversation/ConversationRun.js'
import { LocalConversationMessage } from '../src/features/conversation/LocalConversationMessage.js'
import {
  clearReferenceSelection, deleteReference, promptMenuBoundaries, promptReferences, referenceChange,
  referenceDecorations, referenceSelection, referencesLocked, selectReferenceOnly,
} from '../src/features/conversation/prompt-references.js'
import { findCommand, promptTagRules, promptTags, tagTransaction } from '../src/features/conversation/prompt-tags.js'
import { SessionInputQueue } from '../src/features/conversation/SessionInputQueue.js'
import { prepareDraftReferences, updateReferenceComment } from '../src/models/conversation/content-reference-draft.js'
import { promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {} }))

const key = 'session:test'
const otherKey = 'session:other'
const quote = { id: 'quote', content: '摘录 🐋' }
const note = { id: 'note', content: '<i>原文\n  保留缩进</i>', comment: '<b>反馈\n  保留换行</b>' }
const otherNote = { id: 'other', content: '另一段原文', comment: '具体是放在哪个页面的？' }
const notePreview = '&lt;i&gt;原文 保留缩进&lt;/i&gt;'
const noteComment = '&lt;b&gt;反馈\n  保留换行&lt;/b&gt;'

function previews(html: string) {
  return html.match(/<button\b[^>]*aria-haspopup="dialog"[^>]*>[\s\S]*?<\/button>/g) ?? []
}

function renderMessages(input: string, references: readonly ContentReference[]) {
  const createdAt = '2026-01-01T00:00:00.000Z'
  const session: Session = { id: 's1', sessionKey: 'agent:main:keiko:desktop:local:route-1', agentId: 'main',
    projectId: null, mode: 'normal', status: 'active', createdAt }
  const run: Run = { id: 'r1', sessionId: session.id, agentId: session.agentId, input, references, status: 'running', modelTurns: 0,
    execution: { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin: { kind: 'local' } },
    createdAt, updatedAt: createdAt, result: null, errorReason: null }
  const message: Message = { id: 'm1', runId: run.id, sessionId: session.id, role: 'user', content: input, references, createdAt, recordId: '1' }
  const local = renderToStaticMarkup(createElement(LocalConversationMessage, {
    message: { id: 'local', afterRunId: null, input, references, createdAt, attachments: [], queued: false, status: 'sending' },
    agentName: 'Keiko', onDismiss: () => undefined,
  }))
  const initial = projectConversationRun({ run, messages: [], events: [], tools: [], pendingApproval: null }, session)
  const live = reduceConversationEvent(initial, { type: 'message.committed', runId: run.id, seq: 1, timestamp: createdAt,
    data: { messageId: message.id, message } })
  const history = projectConversationRun({ run: { ...run, status: 'completed' }, messages: [structuredClone(message)],
    events: [], tools: [], pendingApproval: null }, session)
  const formal = (view: ConversationRunView) => renderToStaticMarkup(createElement(ConversationRun, {
    view, agentName: 'Keiko', hideApproval: false, onApprovalResolved: () => undefined, onOpenFile: () => undefined, onOpenFileChange: () => undefined,
  }))
  return [local, formal(live), formal(history)]
}

const setComment = (id: string, comment: string) => promptDraftStore.getState().updateDraft(key, (draft) => ({
  ...draft, references: updateReferenceComment(draft.references, id, comment),
}))

afterEach(() => promptDraftStore.getState().clearDrafts())

describe('引用批注草稿与提交快照', () => {
  it('原文和批注都相同才去重，且引用只加入当前会话草稿', () => {
    const { addReference } = promptDraftStore.getState()
    expect(addReference(key, '同一段方案')).toBe(true)
    expect(addReference(key, '同一段方案')).toBe(false)
    expect(addReference(key, '同一段方案', '请补充检查项')).toBe(true)
    expect(addReference(key, '同一段方案', '请补充检查项')).toBe(false)
    expect(addReference(key, '同一段方案', '请保留原步骤')).toBe(true)
    expect(addReference(otherKey, '同一段方案', '请补充检查项')).toBe(true)
    const { drafts } = promptDraftStore.getState()
    expect(drafts[key].references.map((reference) => reference.comment)).toEqual([undefined, '请补充检查项', '请保留原步骤'])
    expect(drafts[otherKey].references).toHaveLength(1)
  })

  it('方案标题随草稿和批注保留，但不参与去重或提交；只发引用也保留完整原文', () => {
    const { addReference, moveDraft, completeDraft } = promptDraftStore.getState()
    const content = `  原文\n  ${'很长的内容'.repeat(500)}\n`
    const planTitle = 'Automations V1 Plan'
    expect(addReference(key, content, undefined, planTitle)).toBe(true)
    expect(addReference(key, content, undefined, '另一份方案')).toBe(false)
    const { input, references } = promptDraftStore.getState().drafts[key]
    const { id } = references[0]
    expect(input).toBe('')
    expect(prepareDraftReferences(references, input)).toStrictEqual([{ id, content, offset: 0 }])
    setComment(id, '请调整')
    moveDraft(key, otherKey)
    const moved = promptDraftStore.getState().drafts[otherKey]
    expect(moved.references[0].planTitle).toBe(planTitle)
    expect(prepareDraftReferences(moved.references, moved.input)).toStrictEqual([{ id, content, comment: '请调整', offset: 0 }])
    completeDraft(otherKey, moved)
    expect(promptDraftStore.getState().drafts[otherKey]).toBeUndefined()
  })

  it('未放置光标时追加到原文末，句中同位置按添加顺序插入，错误位置不消费草稿', () => {
    const { addReference, updateDraft } = promptDraftStore.getState()
    const input = '  🐋/plan\n  '
    const tags = [{ start: 4, end: 9 }]
    updateDraft(key, (draft) => ({ ...draft, input, tags, references: [quote] }))
    addReference(key, '末尾')
    addReference(key, '句中', '批注', '方案', 4)
    addReference(key, '同位置', undefined, undefined, 4)
    const draft = promptDraftStore.getState().drafts[key]
    const refs = prepareDraftReferences(draft.references, draft.input, draft.tags)
    expect(refs.map(({ content, offset }) => [content, offset])).toEqual([[quote.content, 0], ['句中', 4], ['同位置', 4], ['末尾', input.length]])
    expect(refs[1]).not.toHaveProperty('planTitle')
    for (const offset of [3, 5, input.length + 1]) expect(() => addReference(key, '错误', undefined, undefined, offset)).toThrow('引用位置')
    expect(promptDraftStore.getState().drafts[key]).toBe(draft)
  })

  it('编辑一条不改其他引用或正文；空白批注只在提交副本中省略', () => {
    const { updateDraft, addReference } = promptDraftStore.getState()
    const tags = [{ start: 3, end: 8, description: '制定计划' }]
    const input = '排查 /plan'
    const editedComment = '  新反馈\n保留换行  '
    updateDraft(key, (draft) => ({ ...draft, input, tags, references: [{ ...quote, offset: 0 }, { ...note, offset: 3 }] }))
    setComment(note.id, editedComment)
    setComment(quote.id, ' \n  ')
    const beforeAdd = promptDraftStore.getState().drafts[key]
    expect(addReference(key, quote.content)).toBe(false)
    expect(addReference(key, '最后一条引用')).toBe(true)
    const draft = promptDraftStore.getState().drafts[key]
    const submitted = prepareDraftReferences(draft.references, draft.input, draft.tags)
    expect(draft.input).toBe(input)
    expect(draft.tags).toBe(tags)
    expect(draft.references[0]).toBe(beforeAdd.references[0])
    expect(draft.references[1]).toBe(beforeAdd.references[1])
    expect(draft.references[0].comment).toBe(' \n  ')
    expect(submitted[0]).toStrictEqual({ ...quote, offset: 0 })
    expect(submitted[1]).toStrictEqual({ ...note, offset: 3, comment: editedComment })
    expect(submitted[2].content).toBe('最后一条引用')
  })

  it('新增或编辑超限都不擅自裁剪；提交失败保留草稿', () => {
    const { updateDraft, addReference } = promptDraftStore.getState()
    const longComment = '批'.repeat(12_000)
    updateDraft(key, (draft) => ({ ...draft, references: [quote] }))
    const previous = promptDraftStore.getState().drafts[key]
    expect(() => addReference(key, '方案摘录', longComment)).toThrow('不能超过 32 KiB')
    expect(promptDraftStore.getState().drafts[key]).toBe(previous)

    setComment(quote.id, longComment)
    const edited = promptDraftStore.getState().drafts[key]
    expect(() => prepareDraftReferences(edited.references)).toThrow('不能超过 32 KiB')
    expect(promptDraftStore.getState().drafts[key]).toBe(edited)
    expect(edited.references[0].comment).toBe(longComment)
  })

  it('按原始快照清理已发送引用，保留同一 ID 的后来批注和后来加入的条目', () => {
    const { updateDraft, completeDraft, addReference } = promptDraftStore.getState()
    updateDraft(key, (draft) => ({ ...draft, references: [quote, { ...note, comment: '\n  ' }] }))
    const submitted = promptDraftStore.getState().drafts[key]
    expect(prepareDraftReferences(submitted.references)[1]).not.toHaveProperty('comment')
    setComment(quote.id, '发送后写的批注')
    addReference(key, '发送后加入的原文')
    const edited = promptDraftStore.getState().drafts[key]
    completeDraft(key, submitted)
    expect(promptDraftStore.getState().drafts[key].references).toEqual([edited.references[0], edited.references[2]])
    expect(promptDraftStore.getState().drafts[key].references[0].comment).toBe('发送后写的批注')
    expect(submitted.references[0]).toBe(quote)
  })
})

describe('对话中的引用批注排版', () => {
  it('纯引用与带批注使用成对引号，只有原文节点可以省略', () => {
    const longQuote = { ...quote, content: `https://example.test/${'x'.repeat(500)}` }
    const html = renderToStaticMarkup(createElement(UserMessageContent, { input: '', references: [longQuote, note] }))
    const buttons = previews(html)
    expect(buttons).toHaveLength(2)
    for (const button of buttons) {
      expect(button).toContain('查看原文')
      expect(button).toMatch(/<span[^>]*class="shrink-0">“<\/span>(?:<svg[^>]*含批注[\s\S]*?<\/svg>)?<span[^>]*\btruncate\b[^>]*>[^<]+<\/span><span[^>]*class="shrink-0">”<\/span>/)
      expect(button).not.toContain(noteComment)
    }
    expect(buttons[0]).toContain(longQuote.content)
    expect(buttons[1]).toContain(notePreview)
    expect(buttons[0]).not.toContain('含批注')
    expect(buttons[1]).toContain('含批注')
    expect(html).toContain(`${buttons[1]}：${noteComment}`)
    expect(html).not.toContain(`${buttons[0]}：`)
    expect(html).not.toMatch(/<details\b|<[bi]>|\baria-expanded="true"/)
  })

  it('只有草稿方案带文件标题，图标在左引号内，批注全文在右引号和按钮外且不常驻输入框', () => {
    const plan = { ...note, planTitle: 'Automations V1 Plan', content: note.content + '长'.repeat(500) }
    const [chat, document] = [quote, plan].map((reference) => renderToStaticMarkup(createElement(InlineReference, {
      reference, onChange: () => undefined, onClose: () => undefined,
    })))
    for (const html of [chat, document]) {
      expect(previews(html)).toHaveLength(1)
      expect(html).toContain('inline-flex')
      expect(html).toContain('whitespace-nowrap')
      expect(html).toMatch(/<span[^>]*\btruncate\b[^>]*>[^<]+<\/span><span[^>]*>”<\/span><\/button>/)
      expect(html).not.toMatch(/<textarea\b|<input\b|添加批注|移除引用|data-reference-source/)
    }
    expect(chat).toContain(quote.content)
    expect(chat).not.toContain('<svg')
    expect(document).toContain('lucide-file-text')
    expect(document.indexOf(plan.planTitle)).toBeGreaterThan(-1)
    expect(document.indexOf(notePreview)).toBeGreaterThan(document.indexOf(plan.planTitle))
    expect(document.indexOf('含批注')).toBeGreaterThan(document.indexOf('“'))
    expect(document.indexOf('含批注')).toBeLessThan(document.indexOf(notePreview))
    expect(document).toContain(`</button>：${noteComment}`)
    expect(chat).not.toContain('</button>：')
  })

  it('连续输入、加入批注再输入：组件按 0 和 7 挂载，光标和原文均不包含组件文字', () => {
    const hosts = [{}, {}] as HTMLSpanElement[]
    let state = EditorState.create({ extensions: [promptReferences, referenceDecorations((i) => hosts[i])] })
    const first = { ...quote, offset: 0 }
    state = state.update(referenceChange([first])).state
    state = state.update(state.replaceSelection('改成每天一次。')).state
    expect(state.selection.main.head).toBe(7)
    state = state.update(referenceChange([first, { ...note, offset: state.selection.main.head }])).state
    state = state.update(state.replaceSelection('再补一句。')).state
    expect(state.doc.toString()).toBe('改成每天一次。再补一句。')
    expect(state.selection.main.head).toBe(state.doc.length)
    const [decorations] = state.facet(EditorView.decorations)
    if (!decorations || typeof decorations === 'function') throw new Error('缺少行内引用')
    const cursor = decorations.iter()
    for (const [index, pos] of [0, 7].entries()) {
      expect([cursor.from, cursor.to]).toEqual([pos, pos])
      expect(cursor.value?.spec.side).toBeLessThan(0)
      expect(cursor.value?.spec.widget.toDOM()).toBe(hosts[index])
      cursor.next()
    }
    expect(cursor.value).toBeNull()
  })

  it('修改同一行批注后重新测量光标，移动锚点时仍可复用组件', () => {
    const host = {} as HTMLSpanElement
    let state = EditorState.create({ doc: '甲乙', extensions: [promptReferences, referenceDecorations(() => host)] })
    const widget = (comment: string, offset: number) => {
      state = state.update(referenceChange([{ ...note, comment, offset }])).state
      const [decorations] = state.facet(EditorView.decorations)
      if (!decorations || typeof decorations === 'function') throw new Error('缺少行内引用')
      return decorations.iter().value!.spec.widget
    }
    const original = widget('备注', 0)
    expect(original.eq(widget('改成更长的备注', 0))).toBe(false)
    expect(original.eq(widget('备注', 1))).toBe(true)
    expect(widget('两行\n备注', 1).lineBreaks).toBe(1)
  })

  it('批注后单击正文以命中的文字为准，插字和撤销不改变批注', () => {
    const refs = [{ ...note, comment: '备注', offset: 0 }]
    let state = EditorState.create({ extensions: [history(), promptReferences.init(() => refs), referenceSelection(refs)] })
    state = state.update(state.replaceSelection('甲乙丙丁')).state
    const [select] = state.facet(EditorView.mouseSelectionStyle)
    const text = { nodeType: 3, parentElement: { isContentEditable: true } }
    const view = {
      state, contentDOM: {
        contains: (node: unknown) => node === text,
        ownerDocument: { caretPositionFromPoint: (x: number) => ({ offsetNode: text, offset: x / 10 }) },
      },
      // 行内组件的坐标命中锚点 0，实际点击的是「乙｜丙」。
      posAtCoords: () => 0, posAtDOM: (_node: unknown, offset: number) => offset,
    } as unknown as EditorView
    const down = { button: 0, detail: 1, clientX: 20, clientY: 10 } as MouseEvent
    expect(getDrawSelectionConfig(state).drawRangeCursor).toBe(false)
    const gesture = select(view, down)!
    const selection = gesture.get(down, false, false)
    expect(selection.main).toMatchObject({ anchor: 2, head: 2 })
    expect(gesture.get({ ...down, clientX: 10 }, false, false).main).toMatchObject({ anchor: 2, head: 1 })
    state = state.update({ selection, userEvent: 'select.pointer' }).state
    state = state.update(state.replaceSelection('中')).state
    expect(state.doc.toString()).toBe('甲乙中丙丁')
    expect(state.field(promptReferences)).toEqual(refs)
    undo({ state, dispatch: (tr) => { state = tr.state } })
    expect(state.doc.toString()).toBe('甲乙丙丁')
    expect(state.selection.main.head).toBe(2)
    expect(state.field(promptReferences)).toEqual(refs)
  })

  it('只修正批注后正文的错位，保留正常点击、只读组件、组字和多击的默认行为', () => {
    const refs = [{ ...note, offset: 1 }]
    const state = EditorState.create({ doc: '前甲乙', extensions: [promptReferences.init(() => refs), referenceSelection(refs)] })
    const [select] = state.facet(EditorView.mouseSelectionStyle)
    const text = { nodeType: 3, parentElement: { isContentEditable: true } }
    const range = { startContainer: text, startOffset: 1 }
    const view = {
      state, contentDOM: { contains: () => true, ownerDocument: { caretRangeFromPoint: () => range } },
      posAtCoords: () => 1, posAtDOM: (_node: unknown, offset: number) => 1 + offset,
    } as unknown as EditorView
    const down = { button: 0, detail: 1, clientX: 20, clientY: 10 } as MouseEvent
    expect(select(view, down)?.get(down, false, false).main.head).toBe(2)
    expect(select(view, { ...down, detail: 2 })).toBeNull()
    expect(select(view, { ...down, shiftKey: true })).toBeNull()
    expect(select({ ...view, compositionStarted: true } as EditorView, down)).toBeNull()
    text.parentElement.isContentEditable = false
    expect(select(view, down)).toBeNull()
    text.parentElement.isContentEditable = true
    range.startOffset = 0
    expect(select(view, down)).toBeNull()
    const plain = EditorState.create({ extensions: [referenceSelection([quote])] })
    expect(plain.facet(EditorView.mouseSelectionStyle)).toHaveLength(0)
    expect(referenceSelection([{ ...note, comment: '  ' }])).toBe(referenceSelection([]))
  })

  it.each([['Backspace', deleteCharBackward], ['Delete', deleteCharForward]] as const)('全选后按 %s 同时删除正文、命令和所有位置的引用批注，一次撤销恢复', (_, remove) => {
    const doc = '前/plan后\n🐋'
    const tags = [{ start: 1, end: 6 }]
    const refs = [{ ...quote, offset: 0 }, { ...note, offset: 6 }, { ...otherNote, offset: doc.length }]
    let state = EditorState.create({ doc, extensions: [history(), promptTagRules,
      promptTags.init(() => tags), promptReferences.init(() => refs)] })
    const dispatch = (tr: Transaction) => { state = tr.state }
    selectAll({ state, dispatch })
    expect(remove({ state, dispatch } as EditorView)).toBe(true)
    expect(state.doc.length).toBe(0)
    expect(state.field(promptTags)).toEqual([])
    expect(state.field(promptReferences)).toEqual([])
    undo({ state, dispatch })
    expect(state.doc.toString()).toBe(doc)
    expect(state.field(promptTags)).toEqual(tags)
    expect(state.field(promptReferences)).toEqual(refs)
    redo({ state, dispatch })
    expect(state.doc.length).toBe(0)
    expect(state.field(promptReferences)).toEqual([])
  })

  it.each(['backward', 'forward'] as const)('只有引用和批注时显式全选再删除（%s），可撤销、重做或取消选择', (direction) => {
    const refs = [quote, note, otherNote]
    let state = EditorState.create({ extensions: [history(), promptReferences.init(() => refs)] })
    const dispatch = (tr: Transaction) => { state = tr.state }
    const selected = () => state.facet(EditorView.contentAttributes).some((attrs) => typeof attrs !== 'function' && attrs.class === 'cm-references-selected')
    expect(selected()).toBe(false)
    expect(deleteReference(state, 'forward')).toBeNull()
    expect(selectReferenceOnly({ state, dispatch })).toBe(true)
    expect(selected()).toBe(true)
    clearReferenceSelection({ state, dispatch })
    expect(selected()).toBe(false)
    expect(state.update(deleteReference(state, 'backward')!).state.field(promptReferences)).toEqual([quote, note])
    selectReferenceOnly({ state, dispatch })
    dispatch(state.update(deleteReference(state, direction)!))
    expect(state.field(promptReferences)).toEqual([])
    expect(selected()).toBe(false)
    undo({ state, dispatch })
    expect(state.field(promptReferences)).toEqual(refs)
    redo({ state, dispatch })
    expect(state.field(promptReferences)).toEqual([])
  })

  it('全选覆盖包括纯引用；只删最后一个字、局部选择或提交期间不清空引用', () => {
    const refs = [{ ...note, offset: 0 }]
    const create = (doc: string, locked = false) => EditorState.create({ doc,
      extensions: [promptReferences.init(() => refs), referencesLocked.of(locked)] })
    const replace = (state: EditorState, anchor: number, head: number, insert: string) => {
      const selected = state.update({ selection: { anchor, head } }).state
      return selected.update(selected.replaceSelection(insert)).state.field(promptReferences)
    }
    expect(replace(create('前后'), 2, 0, '新正文')).toEqual([])
    expect(replace(create('前后'), 0, 1, '')).toEqual(refs)
    expect(replace(create('字', true), 0, 1, '')).toEqual(refs)
    expect(create('字').update({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' }).state.field(promptReferences)).toEqual(refs)
    let state = create('')
    selectReferenceOnly({ state, dispatch: (tr) => { state = tr.state } })
    expect(state.update(state.replaceSelection('新正文')).state.field(promptReferences)).toEqual([])
  })

  it('退格只移除紧邻的最后一条；增删和批注可撤销重做，非空选区不触发', () => {
    let state = EditorState.create({ doc: '前后', extensions: [promptReferences, history()] })
    const dispatch = (tr: Transaction) => { state = tr.state }
    const refs = [{ ...quote, offset: 1 }, { ...note, offset: 1 }, { ...otherNote, offset: 2 }]
    dispatch(state.update(referenceChange(refs)))
    expect(deleteReference(state, 'backward')).toBeNull()
    dispatch(state.update({ selection: { anchor: 0, head: 1 } }))
    expect(deleteReference(state, 'backward')).toBeNull()
    dispatch(state.update({ selection: { anchor: 1 } }))
    dispatch(state.update(deleteReference(state, 'backward')!))
    expect(state.field(promptReferences)).toEqual([refs[0], refs[2]])
    expect(state.doc.toString()).toBe('前后')
    undo({ state, dispatch })
    expect(state.field(promptReferences)).toEqual(refs)
    undo({ state, dispatch })
    expect(state.field(promptReferences)).toEqual([])
    redo({ state, dispatch })
    expect(state.field(promptReferences)).toEqual(refs)
    dispatch(state.update(referenceChange(updateReferenceComment(refs, note.id, ''))))
    expect(state.field(promptReferences)[1]).toMatchObject({ offset: 1, comment: '' })
    undo({ state, dispatch })
    expect(state.field(promptReferences)).toEqual(refs)
  })

  it('粘贴、连续删除和撤销重做同时映射原文及命令两侧的引用，删除收拢后仍可还原', () => {
    const refs = [{ ...quote, offset: 1 }, { ...note, offset: 2 }, { ...otherNote, offset: 7 }]
    let state = EditorState.create({ doc: '甲乙/plan丙', extensions: [history(), promptTagRules,
      promptTags.init(() => [{ start: 2, end: 7 }]), promptReferences.init(() => refs)] })
    const dispatch = (tr: Transaction) => { state = tr.state }
    const positions = () => state.field(promptReferences).map(({ offset }) => offset)
    dispatch(state.update({ changes: { from: 1, insert: '🐋\n' }, userEvent: 'input.paste' }))
    expect(positions()).toEqual([1, 5, 10])
    expect(state.field(promptTags)).toEqual([{ start: 5, end: 10 }])
    dispatch(state.update({ changes: { from: 5, to: 10 }, userEvent: 'delete.backward' }))
    dispatch(state.update({ changes: { from: 0, to: 5 }, userEvent: 'delete.backward' }))
    expect(positions()).toEqual([0, 0, 0])
    expect(state.field(promptTags)).toEqual([])
    undo({ state, dispatch })
    expect(positions()).toEqual([1, 5, 10])
    expect(state.field(promptTags)).toEqual([{ start: 5, end: 10 }])
    redo({ state, dispatch })
    expect(positions()).toEqual([0, 0, 0])
    expect(state.doc.toString()).toBe('丙')
  })

  it('句中输入法组字替换与 @ 路径补全只改正文，后半句和文末引用跟随移动', () => {
    const refs = [{ ...quote, offset: 1 }, { ...note, offset: 2 }]
    let state = EditorState.create({ doc: '前后', extensions: [history(), promptReferences.init(() => refs)] })
    const dispatch = (tr: Transaction) => { state = tr.state }
    dispatch(state.update({ changes: { from: 1, insert: 'zhong' }, userEvent: 'input.type.compose.start' }))
    dispatch(state.update({ changes: { from: 1, to: 6, insert: '中' }, userEvent: 'input.type.compose' }))
    expect(state.doc.toString()).toBe('前中后')
    expect(state.field(promptReferences).map(({ offset }) => offset)).toEqual([1, 3])
    undo({ state, dispatch })
    expect(state.doc.toString()).toBe('前后')
    expect(state.field(promptReferences)).toEqual(refs)
    redo({ state, dispatch })
    dispatch(state.update({ changes: { from: 1, insert: '@src' }, userEvent: 'input.type' }))
    const path = '@"/目录/项目.ts" '
    dispatch(state.update({ changes: { from: 1, to: 5, insert: path }, userEvent: 'input.complete' }))
    expect(state.doc.toString()).toBe(`前${path}中后`)
    expect(state.field(promptReferences).map(({ offset }) => offset)).toEqual([1, 3 + path.length])
  })

  it('连续删除两枚命令再撤销时，恢复两枚标签和它们之间的引用', () => {
    const tags = [{ start: 0, end: 5 }, { start: 5, end: 13 }]
    const refs = [{ ...quote, offset: 5 }]
    let state = EditorState.create({ doc: '/plan/skill:a', extensions: [history(), promptTagRules,
      promptTags.init(() => tags), promptReferences.init(() => refs)] })
    const dispatch = (tr: Transaction) => { state = tr.state }
    dispatch(state.update({ changes: { from: 0, to: 5 }, userEvent: 'delete.forward' }))
    dispatch(state.update({ changes: { from: 0, to: 8 }, userEvent: 'delete.forward' }))
    undo({ state, dispatch })
    expect(state.doc.toString()).toBe('/plan/skill:a')
    expect(state.field(promptReferences)).toEqual(refs)
    expect(state.field(promptTags)).toEqual(tags)
    redo({ state, dispatch })
    expect(state.field(promptTags)).toEqual([])
    expect(state.field(promptReferences)).toEqual([{ ...quote, offset: 0 }])
  })

  it('引用可分隔候选词，确认命令后不将引用或批注作为命令', () => {
    const refs = [{ ...note, offset: 1 }, { ...otherNote, offset: 4 }]
    const state = EditorState.create({ doc: '字/pl后', extensions: [promptTagRules, promptReferences.init(() => refs)] })
    const boundaries = promptMenuBoundaries([], refs)
    expect(findCommand(state.doc.toString(), 3, 3, boundaries)?.start).toBe(1)
    const next = tagTransaction(state, 1, 4, '/plan')!.state
    expect(next.field(promptReferences).map(({ offset }) => offset)).toEqual([1, 6])
    expect(next.field(promptTags)).toMatchObject([{ start: 1, end: 6 }])
    expect(next.doc.toString()).toBe('字/plan后')
  })

  it('没有引用或正文时不制造空节点', () => {
    expect(renderToStaticMarkup(createElement(UserMessageContent, { input: '', references: [] }))).toBe('')
  })

  const input = '我在输入框写的正文\n保留第二行'
  const displayCases = [
    { name: '正文夹在两条引用中', input: '改成每天一次。再补一句。',
      references: [{ ...quote, content: '执行频率', offset: 0 }, { ...note, content: '失败重试', comment: '最多三次。', offset: 7 }],
      order: ['执行频率', '改成每天一次。', '失败重试', '：最多三次。', '再补一句。'] },
    { name: '句中同位置与首尾空白', input: '  开头🐋\n结尾  ', references: [{ ...note, offset: 6 }, { ...quote, offset: 6 }],
      order: ['  开头🐋', notePreview, noteComment, quote.content, '\n结尾  '] },
    { name: '只有正文', input, references: [], order: [input] },
    { name: '纯引用', input: '', references: [quote], order: [quote.content] },
    { name: '纯引用附正文', input, references: [quote], order: [quote.content, input] },
    { name: '有批注无正文', input: '', references: [note], order: [notePreview, noteComment] },
    { name: '多条纯引用不合并', input, references: [quote, { id: 'second', content: '第二段摘录' }], order: [quote.content, '第二段摘录', input] },
    { name: '多条混合附正文', input, references: [quote, note, otherNote], order: [quote.content, notePreview, noteComment, otherNote.content, otherNote.comment, input] },
  ]
  it.each(displayCases)('发送占位、流式提交事件和历史气泡显示一致（$name）', ({ input, references, order }) => {
    const [local, ...formal] = renderMessages(input, references)
    for (const [index, html] of [local, ...formal].entries()) {
      expect(previews(html)).toHaveLength(references.length)
      let previous = -1
      for (const text of order) {
        const position = html.indexOf(text, previous + 1)
        expect(position).toBeGreaterThan(previous)
        expect(html.indexOf(text)).toBe(position)
        expect(html.lastIndexOf(text)).toBe(position)
        previous = position
      }
      expect(html.match(/data-reference-excluded=""/g) ?? []).toHaveLength(references.length)
      expect(html.match(/data-reference-source=""/g) ?? []).toHaveLength(input && index ? 1 : 0)
    }
  })

  it('命令前后的引用保留原始标签，跨引用划选时仅需去除排除节点', () => {
    const html = renderToStaticMarkup(createElement(UserMessageContent, { input: '前/plan后', referenceSource: true,
      references: [{ ...quote, offset: 1 }, { ...note, offset: 6 }], commandSpans: [{ start: 1, end: 6 }] }))
    expect(html.match(/内部指令 plan/g)).toHaveLength(1)
    expect(html.indexOf(quote.content)).toBeLessThan(html.indexOf('内部指令 plan'))
    expect(html.indexOf(notePreview)).toBeGreaterThan(html.indexOf('内部指令 plan'))
    expect(html.replace(/<span data-reference-excluded=""[^>]*>[\s\S]*?<\/button>[^<]*<\/span>/g, '').replace(/<[^>]+>/g, '')).toBe('前/plan后')
  })

  it.each([
    { references: [{ ...note, offset: 2 }, { ...quote, offset: 2 }], summary: '1 条批注 · 1 段引用' },
    { references: [note, quote, otherNote], summary: '2 条批注 · 1 段引用' },
    { references: [note], summary: '1 条批注' },
    { references: [quote], summary: '1 段引用' },
  ])('待发送队列继续统计批注和引用（$summary）', ({ references, summary }) => {
    const snapshot: SessionInputSnapshot = { sessionId: 's1', revision: 1, pausedReason: null, activeRunId: null, inputs: [{
      id: 'queued', revision: 1, input: '待发送正文', references, state: 'queued', delivery: 'queue', attachments: [], errorCode: null,
    }] }
    const html = renderToStaticMarkup(createElement(SessionInputQueue, {
      snapshot, canSteer: false, disabled: false, onSnapshot: () => undefined, error: null,
    }))
    expect(html).toContain(`>${summary}</p>`)
    expect(previews(html)).toHaveLength(references.length)
    expect(html).not.toContain('data-reference-source=')
    if ('offset' in references[0]) {
      expect(html).toMatch(/待发<span data-reference-excluded=[\s\S]*?：&lt;b&gt;反馈[\s\S]*?摘录 🐋[\s\S]*?送正文/)
      expect(html).not.toContain('line-clamp-3')
    }
    expect(html).not.toContain('0 条批注')
    expect(html).not.toContain('0 段引用')
  })
})

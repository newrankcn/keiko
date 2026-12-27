import type { ContentReference, Message, Run, Session, SessionInputSnapshot } from '@keiko/protocol/domain'
import { projectConversationRun } from '@keiko/protocol/gateway'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContentReferenceDraftList, UserMessageContent } from '../src/features/conversation/ContentReferences.js'
import { ConversationRun } from '../src/features/conversation/ConversationRun.js'
import { LocalConversationMessage } from '../src/features/conversation/LocalConversationMessage.js'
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
    message: { id: 'local', afterRunId: null, input, references, createdAt, images: [], queued: false, status: 'sending' },
    agentName: 'Keiko', onDismiss: () => undefined,
  }))
  const formal = (snapshotRun: Run) => renderToStaticMarkup(createElement(ConversationRun, {
    view: projectConversationRun({ run: snapshotRun, messages: [message], events: [], tools: [], pendingApproval: null }, session),
    agentName: 'Keiko', hideApproval: false, onApprovalResolved: () => undefined, onOpenFile: () => undefined, onOpenFileChange: () => undefined,
  }))
  return [local, formal(run), formal({ ...run, status: 'completed' })]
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

  it('编辑一条不改其他引用或正文；空白批注只在提交副本中省略', () => {
    const { updateDraft, addReference } = promptDraftStore.getState()
    const tags = [{ start: 3, end: 8, description: '制定计划' }]
    const input = '排查 /plan'
    const editedComment = '  新反馈\n保留换行  '
    updateDraft(key, (draft) => ({ ...draft, input, tags, references: [quote, note] }))
    setComment(note.id, editedComment)
    setComment(quote.id, ' \n  ')
    const beforeAdd = promptDraftStore.getState().drafts[key]
    expect(addReference(key, quote.content)).toBe(false)
    expect(addReference(key, '最后一条引用')).toBe(true)
    const draft = promptDraftStore.getState().drafts[key]
    const submitted = prepareDraftReferences(draft.references)
    expect(draft.input).toBe(input)
    expect(draft.tags).toBe(tags)
    expect(draft.references[0]).toBe(beforeAdd.references[0])
    expect(draft.references[1]).toBe(beforeAdd.references[1])
    expect(draft.references[0].comment).toBe(' \n  ')
    expect(submitted[0]).toStrictEqual(quote)
    expect(submitted[1]).toStrictEqual({ ...note, comment: editedComment })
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
      expect(button).toMatch(/<span[^>]*class="shrink-0">“<\/span><span[^>]*\btruncate\b[^>]*>[^<]+<\/span><span[^>]*class="shrink-0">”<\/span>/)
      expect(button).not.toContain(noteComment)
    }
    expect(buttons[0]).toContain(longQuote.content)
    expect(buttons[1]).toContain(notePreview)
    expect(html.indexOf(noteComment)).toBeGreaterThan(html.indexOf(buttons[1]) + buttons[1].length - 1)
    expect(html).not.toMatch(/<details\b|<[bi]>|\baria-expanded="true"/)
  })

  it('编辑列表为每条保留独立批注输入和移除按钮；原文不可编辑', () => {
    const html = renderToStaticMarkup(createElement(ContentReferenceDraftList, {
      references: [quote, note], onCommentChange: () => undefined, onRemove: () => undefined, disabled: true,
    }))
    expect(previews(html)).toHaveLength(2)
    expect(html).toMatch(/<textarea\b[^>]*disabled=""[^>]*aria-label="第 1 条批注内容"[^>]*><\/textarea>/)
    expect(html).toMatch(/<textarea\b[^>]*disabled=""[^>]*aria-label="第 2 条批注内容"[^>]*>&lt;b&gt;反馈\n {2}保留换行&lt;\/b&gt;<\/textarea>/)
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*aria-label="移除第 1 条引用"/)
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*aria-label="移除第 2 条引用"/)
    expect(html.indexOf('第 2 条批注内容')).toBeGreaterThan(html.indexOf(notePreview))
    expect(html).not.toContain('data-reference-source')
  })

  it('没有引用或正文时不制造空节点', () => {
    expect(renderToStaticMarkup(createElement(UserMessageContent, { input: '', references: [] }))).toBe('')
  })

  const input = '我在输入框写的正文\n保留第二行'
  const displayCases = [
    { name: '只有正文', input, references: [], order: [input] },
    { name: '纯引用', input: '', references: [quote], order: [quote.content] },
    { name: '纯引用附正文', input, references: [quote], order: [quote.content, input] },
    { name: '有批注无正文', input: '', references: [note], order: [notePreview, noteComment] },
    { name: '多条纯引用不合并', input, references: [quote, { id: 'second', content: '第二段摘录' }], order: [quote.content, '第二段摘录', input] },
    { name: '多条混合附正文', input, references: [quote, note, otherNote], order: [quote.content, notePreview, noteComment, otherNote.content, otherNote.comment, input] },
  ]
  it.each(displayCases)('发送占位和历史气泡显示一致（$name）', ({ input, references, order }) => {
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
      if (input && index) expect(html).toContain(`data-reference-source="" class="whitespace-pre-wrap wrap-anywhere">${input}</span>`)
      else expect(html).not.toContain('data-reference-source=')
    }
  })

  it.each([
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
    expect(html).not.toContain('0 条批注')
    expect(html).not.toContain('0 段引用')
  })
})

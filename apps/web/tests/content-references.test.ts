import type { Message, Run, Session, SessionInputSnapshot } from '@keiko/protocol/domain'
import { projectConversationRun } from '@keiko/protocol/gateway'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContentReferenceCards, MessageReferences } from '../src/features/conversation/ContentReferences.js'
import { ConversationRun } from '../src/features/conversation/ConversationRun.js'
import { LocalConversationMessage } from '../src/features/conversation/LocalConversationMessage.js'
import { SessionInputQueue } from '../src/features/conversation/SessionInputQueue.js'
import { promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {} }))

const key = 'session:test'
const otherKey = 'session:other'
const quote = { id: 'quote', content: '摘录 🐋' }
const note = { id: 'note', content: '<i>原文\n  保留缩进</i>', comment: '<b>反馈\n  保留换行</b>' }
const otherNote = { id: 'other', content: '另一段原文', comment: '具体是放在哪个页面的？' }

function summaries(html: string) {
  return html.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/g) ?? []
}

afterEach(() => promptDraftStore.getState().clearDrafts())

describe('对话草稿与消息中的引用批注', () => {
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

  it('批注超限时保留已有草稿，不静默截断或添加', () => {
    const { addReference } = promptDraftStore.getState()
    addReference(key, '原有引用')
    const previous = promptDraftStore.getState().drafts[key]
    expect(() => addReference(key, '方案摘录', '批'.repeat(12_000))).toThrow('不能超过 32 KiB')
    expect(promptDraftStore.getState().drafts[key]).toBe(previous)
  })

  it('空列表不渲染；只有单段纯引用时可预览，字数留在展开区', () => {
    expect(renderToStaticMarkup(createElement(MessageReferences))).toBe('')
    expect(renderToStaticMarkup(createElement(MessageReferences, { references: [] }))).toBe('')
    const html = renderToStaticMarkup(createElement(MessageReferences, { references: [quote], showPreview: true }))
    expect(summaries(html)).toHaveLength(1)
    expect(summaries(html)[0]).toContain('>引用</span>')
    expect(summaries(html)[0]).toContain(quote.content)
    expect(summaries(html)[0]).not.toContain('4 字')
    expect(html).toContain('4 字')
    expect(html).not.toMatch(/<details\b[^>]*\sopen=/)
  })

  it('草稿和历史消息的批注均不进入原文折叠，且保留纯文本和换行', () => {
    const references = [note]
    const draft = renderToStaticMarkup(createElement(ContentReferenceCards, { references, onRemove: () => undefined, disabled: true }))
    const message = renderToStaticMarkup(createElement(MessageReferences, { references, showPreview: true }))
    for (const html of [draft, message]) {
      const [visible, detail] = html.split('<details')
      expect(summaries(html)).toHaveLength(1)
      expect(visible).toContain('批注')
      expect(visible).toContain('&lt;b&gt;反馈\n  保留换行&lt;/b&gt;')
      expect(visible).not.toContain('原文\n  保留缩进')
      expect(detail).toContain('查看原文')
      expect(detail).toContain('&lt;i&gt;原文\n  保留缩进&lt;/i&gt;')
      expect(detail).not.toContain('反馈')
      expect(html).not.toMatch(/<[bi]>/)
    }
    expect(draft).toMatch(/<\/details><\/div><button[^>]*disabled=""[^>]*aria-label="移除批注"/)
  })

  it('混合多条保留顺序并直接显示所有批注，只有纯引用才分组', () => {
    const html = renderToStaticMarkup(createElement(MessageReferences, { references: [note, quote, otherNote] }))
    const headings = summaries(html)
    expect(headings).toHaveLength(3)
    expect(headings[0]).toContain('查看原文')
    expect(headings[1]).toContain('引用 2')
    expect(headings[2]).toContain('查看原文')
    expect(headings.join('')).not.toContain(quote.content)
    const visible = html.replace(/<details\b[\s\S]*?<\/details>/g, '')
    expect(visible).toContain('批注 1')
    expect(visible).toContain('批注 3')
    expect(visible).toContain(otherNote.comment)
    expect(visible.indexOf('批注 1')).toBeLessThan(visible.indexOf('批注 3'))
    expect(html.indexOf('批注 1')).toBeLessThan(html.indexOf('引用 2'))
    expect(html.indexOf('引用 2')).toBeLessThan(html.indexOf('批注 3'))

    const grouped = renderToStaticMarkup(createElement(MessageReferences, {
      references: [quote, { id: 'second_quote', content: '第二段摘录' }], showPreview: true,
    }))
    expect(summaries(grouped)).toHaveLength(3)
    expect(summaries(grouped)[0]).toContain('2 段引用')
    expect(summaries(grouped).join('')).not.toContain(quote.content)
    expect(grouped).not.toMatch(/<details\b[^>]*\sopen=/)
  })

  it.each([[quote], [quote, otherNote]].map((references) => ({ references, count: references.length })))('发送占位和历史回显均优先显示实际正文（$count 段）', ({ references }) => {
    const input = '我在输入框写的正文'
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
    for (const html of [local, formal(run), formal({ ...run, status: 'completed' })]) {
      expect(html.split('<details')[0]).toContain(input)
      expect(summaries(html).join('')).not.toContain(quote.content)
      expect(html).toContain(quote.content)
    }
  })

  it.each([
    { references: [note, quote, otherNote], summary: '2 条批注 · 1 段引用' },
    { references: [note], summary: '1 条批注' },
    { references: [quote], summary: '1 段引用' },
  ])('待发送队列分别统计批注和引用（$summary）', ({ references, summary }) => {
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

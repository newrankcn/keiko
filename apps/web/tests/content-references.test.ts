import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { ContentReferenceCards, MessageReferences } from '../src/features/conversation/ContentReferences.js'
import { promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'

const key = 'session:test'
const otherKey = 'session:other'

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

  it('草稿和历史消息均独立展示批注，且按纯文本回显', () => {
    const references = [{ id: 'ref_1', content: '原文摘录', comment: '<b>补充条件</b>' }]
    for (const html of [
      renderToStaticMarkup(createElement(ContentReferenceCards, { references })),
      renderToStaticMarkup(createElement(MessageReferences, { references })),
    ]) {
      expect(html).toContain('原文摘录')
      expect(html).toContain('批注')
      expect(html).toContain('&lt;b&gt;补充条件&lt;/b&gt;')
      expect(html).not.toContain('<b>补充条件</b>')
    }
  })
})

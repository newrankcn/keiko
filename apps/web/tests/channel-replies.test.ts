import { afterEach, describe, expect, it } from 'vitest'
import { resolveReplySelection } from '../src/models/conversation/channel-replies.js'
import { promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'

const direct = { inboxId: 'in-a', channelType: 'wecom', accountId: 'bot-a', peer: { kind: 'direct', id: 'a' } } as const
const group = { ...direct, inboxId: 'in-g', peer: { kind: 'group', id: 'g' } } as const
const otherBot = { ...group, inboxId: 'in-b', accountId: 'bot-b' }

describe('Web 渠道同步目标', () => {
  afterEach(() => promptDraftStore.getState().clearDrafts())

  it('共享私聊即使只有一个目标也须手选，隔离私聊和单机器人群默认勾选', () => {
    expect(resolveReplySelection('main', true, [direct]).selected).toBeNull()
    expect(resolveReplySelection('dm', false, [direct]).selected).toBe(direct)
    const initial = resolveReplySelection('group', false, [group])
    expect(initial.selected).toBe(group)
    expect(resolveReplySelection('group', false, [otherBot, group], initial).selected).toBeNull()
  })

  it('保留手动取消和指定的收件，目标失效或切换会话后不转发到其他机器人', () => {
    const previous = { ...resolveReplySelection('group', false, [group]), manual: true }
    const newer = { ...group, inboxId: 'new-in' }
    expect(resolveReplySelection('group', false, [newer], { ...previous, selected: null }).selected).toBeNull()
    expect(resolveReplySelection('group', false, [newer, otherBot], previous).selected).toBe(group)
    expect(resolveReplySelection('group', false, [otherBot], previous).selected).toBeNull()
    expect(resolveReplySelection('main', true, [direct], previous).selected).toBeNull()
  })

  it('先取消同步再输入，切换会话后保留原草稿的选择，提交成功只重置对应草稿', () => {
    const key = 'session:group'
    const { setReply, updateDraft, completeDraft } = promptDraftStore.getState()
    setReply(key, { sessionId: 'group', selected: null, manual: true })
    updateDraft(key, (draft) => ({ ...draft, input: '仅在 Web 查看' }))
    setReply('session:main', { sessionId: 'main', selected: direct, manual: true })

    const submitted = promptDraftStore.getState().drafts[key]!
    expect(submitted.input).toBe('仅在 Web 查看')
    expect(resolveReplySelection('group', false, [group], submitted.reply).selected).toBeNull()
    completeDraft(key, submitted)
    const { drafts } = promptDraftStore.getState()
    expect(resolveReplySelection('group', false, [group], drafts[key]?.reply).selected).toBe(group)
    expect(drafts['session:main']?.reply?.selected).toBe(direct)
  })

  it('迟到的提交结果保留重新编辑的草稿和手动选择，目标失效后持续取消同步', () => {
    const key = 'session:group'
    const { setReply, updateDraft, completeDraft } = promptDraftStore.getState()
    updateDraft(key, (draft) => ({ ...draft, input: '第一轮' }))
    const submitted = promptDraftStore.getState().drafts[key]!
    updateDraft(key, (draft) => ({ ...draft, input: '第二轮' }))
    setReply(key, { sessionId: 'group', selected: group, manual: true })
    completeDraft(key, submitted)
    const current = promptDraftStore.getState().drafts[key]!
    expect(current.input).toBe('第二轮')
    expect(resolveReplySelection('group', false, [otherBot, group], current.reply).selected).toBe(group)
    setReply(key, resolveReplySelection('group', false, [otherBot], current.reply))
    expect(resolveReplySelection('group', false, [otherBot], promptDraftStore.getState().drafts[key]?.reply).selected).toBeNull()
  })

  it('提交后只修改同步开关，旧回执清空已提交正文并保留新的取消选择', () => {
    const key = 'session:group'
    const { setReply, updateDraft, completeDraft } = promptDraftStore.getState()
    setReply(key, resolveReplySelection('group', false, [group]))
    updateDraft(key, (draft) => ({ ...draft, input: '已提交的正文' }))
    const submitted = promptDraftStore.getState().drafts[key]!
    setReply(key, { sessionId: 'group', selected: null, manual: true })
    completeDraft(key, submitted)
    expect(promptDraftStore.getState().drafts[key]).toMatchObject({ input: '', reply: { selected: null, manual: true } })
  })
})

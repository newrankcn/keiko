import { describe, expect, it } from 'vitest'
import { assertSessionRecord } from '../src/domain/session-record.js'
import { classifyInput, editCommandSpans, MAX_COMMAND_SPANS, parseCommandSpans } from '../src/domain/command.js'
import { canSyncWebReply, parseSessionInputPayload } from '../src/domain/session-input.js'

const invalid = { code: 'INVALID_ARGUMENTS' }
const span = (start: number, end: number) => ({ start, end })

describe('原文与命令位置', () => {
  it('按 UTF-16 范围识别相邻标签，不更改原文、换行、缩进或未标注的同名词', () => {
    const input = '🧪 /plan排查 /skill:b/skill:a /skill:b\n  日志 /plan'
    const commandSpans = [span(3, 8), span(11, 19), span(19, 27), span(28, 36)]
    const payload = parseSessionInputPayload({ input, commandSpans })
    expect(payload).toMatchObject({ input, commandSpans })
    expect(classifyInput(input, payload.commandSpans)).toEqual({
      plan: true, control: undefined, skills: ['b', 'a'], task: '🧪 排查 \n  日志 /plan', invalidSkill: false,
    })
  })

  it.each([null, {}, [span(0, 0)], [span(0, 7)], [span(1, 6)], [span(2, 8)], [span(2.5, 7)],
    [{ ...span(2, 7), name: 'plan' }], [span(2, 7), span(2, 7)], Array.from({ length: MAX_COMMAND_SPANS + 1 }, () => span(2, 7)),
  ])('拒绝坏范围或多余字段：%j', (value) => {
    expect(() => parseCommandSpans('🧪/plan', value)).toThrow(expect.objectContaining(invalid))
  })

  it('只合并原文合法的手写前缀，不二次解析从标签后露出的正文', () => {
    const input = '/plan /skill:manual 需求 /skill:extra /skill:manual'
    const tags = [span(0, 5), span(23, 35), span(36, 49)]
    expect(classifyInput(input, parseCommandSpans(input, tags))).toMatchObject({ plan: true, skills: ['manual', 'extra'] })
    expect(classifyInput('/plan/skill:literal', [span(0, 5)])).toMatchObject({ plan: true, skills: [], task: '/skill:literal' })
    expect(classifyInput('/skill:a /skill:b 任务')).toMatchObject({ skills: ['a'], task: '/skill:b 任务' })
    expect(classifyInput('/skill:a,b 任务')).toMatchObject({ skills: [], invalidSkill: true })
    expect(classifyInput('任务 /plan /skill:a')).toMatchObject({ plan: false, skills: [], task: '任务 /plan /skill:a' })
    expect(classifyInput('段落 /skill:a', [])).toEqual(classifyInput('段落 /skill:a'))
  })

  it('只在执行副本展开 MCP 提示，且不自动产生控制指令', () => {
    const input = '读/mcp:资料正文'
    expect(classifyInput(input, parseCommandSpans(input, [span(1, 8)]))).toMatchObject({
      plan: false, control: undefined, task: '读 请使用 MCP 服务 资料 协助完成任务。 正文',
    })
  })

  it('对独立命令统一判断附件、引用和渠道回复资格', () => {
    const input = '/plan/plan'
    const commandSpans = [span(0, 5), span(5, 10)]
    expect(classifyInput(input, commandSpans).control).toBe('/plan')
    expect(canSyncWebReply(input, commandSpans)).toBe(false)
    const attachmentIds = ['img_00000000-0000-4000-8000-000000000001']
    expect(parseSessionInputPayload({ input, commandSpans, attachmentIds })).toMatchObject({ input, commandSpans, attachmentIds })
    expect(classifyInput(input, commandSpans, attachmentIds.length).control).toBeUndefined()
    expect(() => parseSessionInputPayload({ input, commandSpans, references: [{ id: 'ref_1', content: '资料' }] })).toThrow(expect.objectContaining(invalid))
    expect(() => parseSessionInputPayload({ input: '任务 /compact', commandSpans: [span(3, 11)] })).toThrow(expect.objectContaining(invalid))
    expect(canSyncWebReply('/plan/skill:a', [span(0, 5), span(5, 13)])).toBe(true)
  })

  it('旧编辑仅在原文不变时可以省略新范围，空数组显式清除', () => {
    const previous = { input: '任务 /plan', commandSpans: [span(3, 8)] }
    expect(editCommandSpans(previous, previous.input, undefined)).toEqual(previous.commandSpans)
    expect(editCommandSpans(previous, '改写正文', [])).toEqual([])
    expect(() => editCommandSpans(previous, '改写正文', undefined)).toThrow(expect.objectContaining(invalid))
  })

  it('存储仅允许原始用户消息携带位置，损坏位置不能回退为普通正文', () => {
    const timestamp = '2026-12-25T00:00:00.000Z'
    const record = { type: 'pi.entry', timestamp, seq: null, sessionId: 's', runId: 'r',
      data: { id: 'entry', parentId: null, customType: 'keiko.host-message', type: 'custom', timestamp,
        data: { role: 'user', content: '任务 /plan', commandSpans: [span(3, 8)] } } }
    expect(() => assertSessionRecord(record)).not.toThrow()
    expect(() => assertSessionRecord({ ...record, data: { ...record.data, data: { ...record.data.data, role: 'assistant' } } }))
      .toThrow(expect.objectContaining({ code: 'STORAGE_CONSISTENCY_ERROR' }))
    record.data.data.commandSpans = [span(3, 9)]
    expect(() => assertSessionRecord(record)).toThrow(expect.objectContaining({ code: 'STORAGE_CONSISTENCY_ERROR' }))
  })
})

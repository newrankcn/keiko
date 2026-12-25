import { sessionPlanHref, type Session, type SessionPlanSummary } from '@keiko/protocol/domain'
import { describe, expect, it, vi } from 'vitest'
import { submitPlanImplementation, type PlanImplementationRequest } from '../src/models/conversation/plan-implementation.js'

const timestamp = '2026-01-01T00:00:00.000Z'
const session: Session = {
  id: 'sess_plan', sessionKey: 'agent:main:keiko:desktop:local:plan', agentId: 'main', projectId: null,
  createdAt: timestamp, status: 'active', mode: 'plan', revision: '4',
}
const normal: Session = { ...session, mode: 'normal', revision: '5' }
const planId = 'plan_a1b2c3d4-1234-4567-8abc-0123456789ab'
const plan: SessionPlanSummary = {
  id: planId, title: '最新方案', fileName: '方案-abc123.md', revision: 'a'.repeat(64), createdAt: timestamp,
  updatedAt: timestamp, href: sessionPlanHref(session.id, planId),
}
const accepted = { session: normal, run: { runId: 'run_1', sessionId: session.id, status: 'pending' as const } }

type Actions = Parameters<typeof submitPlanImplementation>[3]

function setup() {
  const retries = new Map<string, PlanImplementationRequest>()
  const actions = {
    assertAvailable: vi.fn<Actions['assertAvailable']>(),
    readPlan: vi.fn<Actions['readPlan']>().mockResolvedValue(plan),
    readSession: vi.fn<Actions['readSession']>().mockResolvedValue({ session, activeRunId: null, capabilities: { canStartRun: true } }),
    newKey: vi.fn<Actions['newKey']>().mockReturnValue('desktop_once'),
    dispatch: vi.fn<Actions['dispatch']>().mockResolvedValue(accepted),
  }
  return { ...actions, retries, submit: () => submitPlanImplementation(session.id, planId, retries, actions) }
}

describe('实施卡片不发送聊天消息', () => {
  it('只提交目标和原请求键，由同一受理回执更新模式并定位 Run', async () => {
    const h = setup()
    await expect(h.submit()).resolves.toEqual(accepted)
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id, planId, revision: plan.revision, key: 'desktop_once' })
    expect(h.retries.size).toBe(0)
  })

  it('结果未知不自动重试；显式重试不更换目标、修订或幂等键', async () => {
    const h = setup()
    h.dispatch.mockRejectedValueOnce(new Error('断线'))
    await expect(h.submit()).rejects.toThrow('未收到实施确认')
    expect(h.dispatch).toHaveBeenCalledTimes(1)
    h.readPlan.mockResolvedValue({ ...plan, revision: 'b'.repeat(64) })
    await expect(h.submit()).resolves.toEqual(accepted)
    expect(h.dispatch.mock.calls[1]).toEqual(h.dispatch.mock.calls[0])
    expect(h.readPlan).toHaveBeenCalledTimes(1)
    expect(h.newKey).toHaveBeenCalledTimes(1)
    expect(h.retries.size).toBe(0)
  })

  it('明确的修订冲突丢弃过期请求，下次点击重新读取', async () => {
    const h = setup()
    h.dispatch.mockRejectedValueOnce(Object.assign(new Error('修订冲突'), { status: 409 }))
    await expect(h.submit()).rejects.toThrow('修订冲突')
    expect(h.retries.size).toBe(0)
    h.readPlan.mockResolvedValue({ ...plan, revision: 'b'.repeat(64) })
    h.newKey.mockReturnValue('desktop_new')
    await h.submit()
    expect(h.dispatch).toHaveBeenLastCalledWith({ sessionId: session.id, planId, revision: 'b'.repeat(64), key: 'desktop_new' })
  })

  it.each([
    { activeRunId: 'run_busy', capabilities: { canStartRun: true } },
    { activeRunId: null, capabilities: { canStartRun: false } },
    { activeRunId: null, capabilities: { canStartRun: true, canQueueWebInput: true } },
  ])('忙碌、渠道或只读会话不提交：%j', async (availability) => {
    const h = setup()
    h.readSession.mockResolvedValueOnce({ session, ...availability })
    await expect(h.submit()).rejects.toThrow('无法直接发起实施')
    expect(h.dispatch).not.toHaveBeenCalled()
  })

  it('读取失败、归属不符或导航切换时不提交', async () => {
    const h = setup()
    h.readPlan.mockRejectedValueOnce(new Error('方案已不存在'))
    await expect(h.submit()).rejects.toThrow('方案已不存在')
    h.readPlan.mockResolvedValueOnce({ ...plan, href: sessionPlanHref('other', planId) })
    await expect(h.submit()).rejects.toThrow('方案的修订')
    let available = true
    h.assertAvailable.mockImplementation(() => { if (!available) throw new Error('会话已切换') })
    const reading = h.submit()
    available = false
    await expect(reading).rejects.toThrow('会话已切换')
    expect(h.dispatch).not.toHaveBeenCalled()
    expect(h.retries.size).toBe(0)
  })
})

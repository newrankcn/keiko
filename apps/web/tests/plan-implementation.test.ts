import { sessionPlanHref, type Session, type SessionPlanSummary } from '@keiko/protocol/domain'
import { describe, expect, it, vi } from 'vitest'
import { preparePlanImplementation } from '../src/models/conversation/plan-implementation.js'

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

type Preparation = Parameters<typeof preparePlanImplementation>[3]

function preparation(current = session) {
  return {
    assertAvailable: vi.fn<Preparation['assertAvailable']>(),
    readPlan: vi.fn<Preparation['readPlan']>().mockResolvedValue(plan),
    readSession: vi.fn<Preparation['readSession']>().mockResolvedValue({ session: current, activeRunId: null, capabilities: { canStartRun: true } }),
    exitPlanMode: vi.fn<Preparation['exitPlanMode']>().mockResolvedValue(normal),
    onModeChanged: vi.fn<Preparation['onModeChanged']>(),
  }
}

describe('直接实施前的方案与会话校验', () => {
  it('按方案稳定 ID 读取当前修订，获知退出计划模式成功后才返回实施消息', async () => {
    const deps = preparation()
    const input = await preparePlanImplementation(session.id, planId, undefined, deps)

    expect(deps.readPlan).toHaveBeenCalledExactlyOnceWith(session.id, planId)
    expect(deps.readSession).toHaveBeenCalledExactlyOnceWith(session.id)
    expect(deps.exitPlanMode).toHaveBeenCalledExactlyOnceWith(session.id, session.revision)
    expect(deps.onModeChanged).toHaveBeenCalledExactlyOnceWith(normal)
    expect(input).toContain(planId)
    expect(input).toContain(`revision 为 ${plan.revision}`)
    expect(input).toContain('修订匹配时实施，否则停止')
  })

  it('普通模式跳过切换；结果未知的重试保留原输入和修订', async () => {
    const deps = preparation(normal)
    const original = `请实施方案 ${planId}，修订为 ${'b'.repeat(64)}。`
    await expect(preparePlanImplementation(session.id, planId, original, deps)).resolves.toBe(original)
    expect(deps.readSession).toHaveBeenCalledExactlyOnceWith(session.id)
    expect(deps.readPlan).not.toHaveBeenCalled()
    expect(deps.exitPlanMode).not.toHaveBeenCalled()
    expect(deps.onModeChanged).not.toHaveBeenCalled()
  })

  it.each([
    { activeRunId: 'run_busy', capabilities: { canStartRun: true } },
    { activeRunId: null, capabilities: { canStartRun: false } },
    { activeRunId: null, capabilities: { canStartRun: false, canQueueWebInput: true } },
  ])('有活动任务或不允许直接发送时不切换模式：%j', async (availability) => {
    const deps = preparation()
    deps.readSession.mockResolvedValueOnce({ session, ...availability })
    await expect(preparePlanImplementation(session.id, planId, undefined, deps)).rejects.toThrow('无法直接发起实施')
    expect(deps.exitPlanMode).not.toHaveBeenCalled()
  })

  it('计划读取失败或切换冲突时不返回可发送的实施消息', async () => {
    const deps = preparation()
    deps.readPlan.mockRejectedValueOnce(new Error('方案已不存在'))
    await expect(preparePlanImplementation(session.id, planId, undefined, deps)).rejects.toThrow('方案已不存在')
    expect(deps.exitPlanMode).not.toHaveBeenCalled()

    deps.exitPlanMode.mockRejectedValueOnce(new Error('会话修订冲突'))
    await expect(preparePlanImplementation(session.id, planId, undefined, deps)).rejects.toThrow('会话修订冲突')
    expect(deps.onModeChanged).not.toHaveBeenCalled()
  })

  it('切换会话或会话开始运行后，不继续执行下一项操作', async () => {
    const deps = preparation()
    let available = true
    deps.assertAvailable.mockImplementation(() => {
      if (!available) throw new Error('原会话已切换或变忙')
    })
    const reading = preparePlanImplementation(session.id, planId, undefined, deps)
    available = false
    await expect(reading).rejects.toThrow('原会话已切换或变忙')
    expect(deps.exitPlanMode).not.toHaveBeenCalled()

    available = true
    deps.exitPlanMode.mockImplementationOnce(() => {
      available = false
      return Promise.resolve(normal)
    })
    await expect(preparePlanImplementation(session.id, planId, undefined, deps)).rejects.toThrow('原会话已切换或变忙')
    expect(deps.onModeChanged).toHaveBeenCalledExactlyOnceWith(normal)
  })
})

import { describe, expect, it, vi } from 'vitest'
import {
  buildKeikoSessionKey, PLAN_TOOL_VERSION, sessionPlanHref,
  type ChannelMessageStore, type PlanOperationGuard, type Run, type Session, type SessionStore, type ToolContext,
} from '@keiko/protocol'
import { createPlanTools } from '../src/plan-tools.js'

const sessionKey = buildKeikoSessionKey('main', 'plan-tools')
const planId = 'plan_abcdef01-1234-4567-8abc-0123456789ab'
const target = { planId, revision: 'a'.repeat(64) }

function setup(revision = target.revision, mode: Session['mode'] = 'normal', implementation = true) {
  const session: Session = { id: 'session_plan', agentId: 'main', sessionKey, projectId: null,
    mode, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' }
  const run: Run = { id: 'run_plan', sessionId: session.id, agentId: session.agentId, input: '', ...(implementation ? { planImplementation: target } : {}),
    status: 'running', modelTurns: 0,
    execution: { version: 1, runtimeKey: sessionKey, baseSessionKey: sessionKey, origin: { kind: 'local' } },
    createdAt: session.createdAt, updatedAt: session.createdAt, result: null, errorReason: null }
  const plans = {
    list: vi.fn(async () => []),
    get: vi.fn(async (_sessionId: string, _planId: string, guard?: PlanOperationGuard) => {
      await guard?.validate()
      return { id: planId, title: 'Pinned', fileName: 'pinned.md', revision,
        createdAt: session.createdAt, updatedAt: session.createdAt, href: sessionPlanHref(session.id, planId), content: '# pinned\n' }
    }),
    write: vi.fn(),
  }
  const store = { getRun: vi.fn(async () => run), getSession: vi.fn(async () => session), assertSessionUsable: vi.fn(async () => undefined) }
  const channels = { getInboundByRunId: vi.fn() }
  const tool = createPlanTools(plans, store as unknown as SessionStore, channels as unknown as ChannelMessageStore)
    .find((entry) => entry.definition.name === 'plan_get')!
  const context = { runId: run.id, sessionId: session.id, agentId: session.agentId, toolCallId: 'read-pinned-plan', signal: new AbortController().signal,
    deadline: new Date(Date.now() + 60_000).toISOString(), maxOutputBytes: 64 * 1024,
    runConfig: { resourceAccess: { enabledTools: ['plan_get'] }, toolVersions: { plan_get: PLAN_TOOL_VERSION } } } as unknown as ToolContext
  return { plans, tool, context }
}

describe('固定方案修订的 plan_get', () => {
  it('普通 Run 返回完整文档，不受方案实施隔离逻辑影响', async () => {
    const h = setup(target.revision, 'normal', false)
    await expect(h.tool.execute({ planId }, h.context)).resolves.toMatchObject({ status: 'succeeded', output: expect.stringContaining('# pinned') })
  })

  it('实施 Run 只允许读取已固定修订；修订变化不向模型返回另一版本', async () => {
    const matching = setup()
    await expect(matching.tool.execute({ planId }, matching.context)).resolves.toMatchObject({
      status: 'succeeded', output: expect.stringContaining(target.revision),
    })

    const changed = setup('b'.repeat(64))
    await expect(changed.tool.execute({ planId }, changed.context)).rejects.toMatchObject({ code: 'PLAN_VERSION_CONFLICT' })
  })

  it('实施执行回到计划模式时拒绝读取执行目标', async () => {
    const h = setup(target.revision, 'plan')
    await expect(h.tool.execute({ planId }, h.context)).rejects.toMatchObject({ code: 'PLAN_FORBIDDEN' })
    expect(h.plans.get).toHaveBeenCalledOnce()
  })
})

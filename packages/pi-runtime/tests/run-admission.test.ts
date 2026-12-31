import { describe, expect, it, vi } from 'vitest'
import {
  buildKeikoSessionKey, DEFAULT_AGENT_LIMITS, type AccessMode, type AgentConfig,
  type Run, type Session, type SessionStore, type StartRunInput,
} from '@keiko/protocol'
import { PiTaskRuntime } from '../src/task-runtime.js'

const sessionKey = buildKeikoSessionKey('main', 'run-admission')
const execution = { version: 1, runtimeKey: sessionKey, baseSessionKey: sessionKey, origin: { kind: 'local' } } as const
const target = { planId: 'plan_abcdef01-1234-4567-8abc-0123456789ab', revision: 'a'.repeat(64) }
const orcaModelId = 'orca-pkg00001/model'
const operations = ['发送', '排队', '实施', '编辑', '继续', '恢复'] as const

/** 只替换存储与模型 I/O，使用真实的配置准备、权限更新和接管门禁。 */
function setup(operation: (typeof operations)[number], agentMode: AccessMode = 'full',
  permissionMode: Session['permissionMode'] = null, modelId?: string) {
  const timestamp = '2026-12-25T00:00:00.000Z'
  let session: Session = { id: 'session', sessionKey, agentId: 'main', projectId: null, mode: 'normal',
    status: 'active', permissionMode, modelId, createdAt: timestamp }
  const agent: AgentConfig = { id: 'main', modelId: 'mock/model', accessMode: agentMode, limits: DEFAULT_AGENT_LIMITS }
  let run: Run = { id: 'previous', sessionId: session.id, agentId: agent.id, execution, input: '原消息',
    status: operation === '编辑' || operation === '继续' ? 'failed' : 'pending', modelTurns: 0,
    result: null, errorReason: null, createdAt: timestamp, updatedAt: timestamp }
  const store = {
    assertSessionUsable: vi.fn(async () => undefined),
    getSession: vi.fn(async () => ({ ...session })),
    getSessionMessageIndex: vi.fn(async () => ({ toolNames: [] })),
    getRun: vi.fn(async (id: string) => id === run.id ? { ...run } : null),
    getRunReopen: vi.fn(async () => null),
    getEvents: vi.fn<SessionStore['getEvents']>(async () => []),
    listToolInvocationsByRun: vi.fn(async () => []),
    createRunAtomic: vi.fn<SessionStore['createRunAtomic']>(async (params) => (run = params.run)),
    reopenRunAtomic: vi.fn<SessionStore['reopenRunAtomic']>(async () => {
      run = { ...run, status: 'pending' }
      return { run, changed: true }
    }),
    // 观察接管时提交的实际权限，随后停止驱动，不打开 Pi Session。
    persistRunExecutionAtomic: vi.fn<SessionStore['persistRunExecutionAtomic']>(async () => false),
    transitionRunStatus: vi.fn(),
    cancelPendingApprovalsAtomic: vi.fn(),
  }
  const model = { supportsTools: true, model: { id: 'model', reasoning: false, input: ['text'] } }
  const resolveModel = vi.fn(async () => model)
  type RuntimeArgs = ConstructorParameters<typeof PiTaskRuntime>
  const runtime = new PiTaskRuntime(store as unknown as RuntimeArgs[0], {
    get: () => undefined, getNames: () => [], getVersions: () => ({}), snapshotExtensions: async () => [],
    retainExtensions: () => () => undefined,
  } as unknown as RuntimeArgs[1], { getExcludedRoots: () => [] } as unknown as RuntimeArgs[2], new Map([[agent.id, agent]]),
  {} as RuntimeArgs[4], { hasModel: () => true, getContextWindow: () => 2048, getModelConfigFingerprint: () => 'fp',
    resolve: resolveModel, isOrcaModel: (id: string) => id === orcaModelId } as unknown as RuntimeArgs[5], undefined,
  { plans: { get: async () => ({ id: target.planId, revision: target.revision }), list: vi.fn(), write: vi.fn() } } as RuntimeArgs[7])

  const submit = () => {
    const admission = { allowExplicitFullAccess: false }
    const input: StartRunInput = { sessionId: session.id, input: '消息', idempotencyKey: 'operation', execution }
    if (operation === '排队') return runtime.start({ ...input, inputRef: '1', inputRevision: 1, requireImmediateCapacity: true })
    if (operation === '实施') return runtime.start({ ...input, ...admission, input: '', planImplementation: target })
    if (operation === '编辑') return runtime.reopen(run.id, { kind: 'edit', input: '编辑后的消息', idempotencyKey: 'edit' }, admission)
    if (operation === '继续') return runtime.reopen(run.id, { kind: 'continue', idempotencyKey: 'continue' }, admission)
    if (operation === '恢复') return runtime.resume(run.id, admission)
    return runtime.start({ ...input, ...admission })
  }
  const deferPreparation = () => {
    const reached = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    resolveModel.mockImplementationOnce(async () => {
      reached.resolve()
      await proceed.promise
      return model
    })
    return { reached: reached.promise, release: proceed.resolve }
  }
  const updatePermission = (mode: AccessMode | null) => runtime.updateSessionPermission(session.id, mode, async () => {
    session = { ...session, permissionMode: mode }
    return session
  })
  return { runtime, store, submit, deferPreparation, updatePermission }
}

describe('从智能体继承 Run 访问模式', () => {
  it.each(operations)('%s：继承 Full 时，按 Full 接管而不要求额外的会话覆盖权限', async (operation) => {
    const h = setup(operation)
    const run = await h.submit()
    await h.runtime.waitForExecution(run.runId)
    expect(h.store.persistRunExecutionAtomic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      runId: run.runId, config: expect.objectContaining({ accessPolicy: expect.objectContaining({ mode: 'full' }) }),
    }))
  })

  it.each([{ agentMode: 'full', permissionMode: 'auto' }, { agentMode: 'auto', permissionMode: null }] as const)(
    '保留 Auto：智能体 $agentMode，会话 $permissionMode', async ({ agentMode, permissionMode }) => {
      const h = setup('发送', agentMode, permissionMode)
      const run = await h.submit()
      await h.runtime.waitForExecution(run.runId)
      expect(h.store.persistRunExecutionAtomic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        config: expect.objectContaining({ accessPolicy: expect.objectContaining({ mode: 'auto' }) }),
      }))
    },
  )

  it.each(['发送', '实施', '编辑', '继续', '恢复'] as const)('%s：准备期间从继承 Full 改为显式 Full，最终拒绝且不更改 Run', async (operation) => {
    const h = setup(operation)
    const preparation = h.deferPreparation()
    const submitted = h.submit()
    try {
      await Promise.race([preparation.reached, submitted])
      await h.updatePermission('full')
    } finally { preparation.release() }
    await expect(submitted).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(h.store.createRunAtomic).not.toHaveBeenCalled()
    expect(h.store.reopenRunAtomic).not.toHaveBeenCalled()
    expect(h.store.persistRunExecutionAtomic).not.toHaveBeenCalled()
    expect(h.store.transitionRunStatus).not.toHaveBeenCalled()
    expect(h.store.cancelPendingApprovalsAtomic).not.toHaveBeenCalled()
  })

  it('检测未完成的套餐调用时切到显式 Full，拒绝恢复且保留原 Run', async () => {
    const h = setup('恢复', 'full', null, orcaModelId)
    const scanning = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    h.store.getEvents.mockImplementationOnce(async (runId) => {
      scanning.resolve()
      await proceed.promise
      return [{ runId, seq: 1, type: 'model.request_started', timestamp: '2026-12-25T00:00:01.000Z', data: {} }]
    })
    const submitted = h.submit()
    try {
      await Promise.race([scanning.promise, submitted])
      await h.updatePermission('full')
    } finally { proceed.resolve() }
    await expect(submitted).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(h.store.persistRunExecutionAtomic).not.toHaveBeenCalled()
    expect(h.store.transitionRunStatus).not.toHaveBeenCalled()
    expect(h.store.cancelPendingApprovalsAtomic).not.toHaveBeenCalled()
  })
})

import { describe, expect, it, vi } from 'vitest'
import {
  buildAutomationSessionKey,
  DEFAULT_AGENT_LIMITS,
  type AgentCatalog,
  type Run,
  type RunExecutionConfig,
  type RunExecutionSnapshot,
  type Session,
  type SessionStore,
  type TaskRuntime,
} from '@keiko/protocol'
import { PiAutomationDraftOptimizer } from '../src/automation-draft-optimizer.js'
import { PiRecoveryService } from '../src/recovery.js'
import type { PiToolRuntime } from '../src/tool-runtime.js'
import type { PiModelResolver } from '../src/model-catalog.js'

const AUTO_KEY = buildAutomationSessionKey('main', 'auto_test_1')
const AUTO_EXECUTION: RunExecutionSnapshot = {
  version: 1,
  baseSessionKey: AUTO_KEY,
  runtimeKey: AUTO_KEY,
  origin: {
    kind: 'automation',
    automationId: 'auto_test_1',
    triggerId: 'alog_test_1',
    source: 'schedule',
  },
}

describe('Pi Runtime automation recovery guard & draft optimizer', () => {
  it('blocks startup recovery when automationRecoveryGuard denies resuming a paused/revoked automation run', async () => {
    const now = '2026-06-01T00:00:00.000Z'
    const run: Run = {
      id: 'run_auto_blocked',
      sessionId: 'sess_auto_1',
      agentId: 'main',
      status: 'running',
      input: '检查系统状态',
      execution: AUTO_EXECUTION,
      effectiveAccessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
      modelTurns: 1,
      createdAt: now,
      updatedAt: now,
      result: null,
      errorReason: null,
    }
    const session: Session = {
      id: 'sess_auto_1',
      sessionKey: AUTO_KEY,
      agentId: 'main',
      projectId: null,
      title: '巡检',
      mode: 'normal',
      createdAt: now,
      status: 'active',
      permissionMode: null,
    }
    const config: RunExecutionConfig = {
      agentId: 'main',
      modelId: 'openai/gpt-5',
      modelConfigFingerprint: 'fp',
      systemPrompt: '',
      accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
      workingDirectory: { path: '/tmp', workDirectory: null },
      resourceAccess: { version: 2, allowedRoots: ['/tmp'], autoAllowedRoots: ['/tmp'], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
      toolVersions: {},
      execution: AUTO_EXECUTION,
      limits: DEFAULT_AGENT_LIMITS,
    }

    const transitions: Array<{ toStatus: string; errorReason?: string }> = []
    const store = {
      listActiveRuns: async () => [run],
      assertSessionUsable: async () => undefined,
      getRunReopen: async () => null,
      listToolInvocationsByRun: async () => [],
      listApprovalsByRun: async () => [],
      getRunCancelRequest: async () => null,
      getSession: async () => session,
      getRun: async () => run,
      getRunExecution: async () => ({ config, accessRevision: 1 }),
      getPendingApprovalByRun: async () => null,
      getPendingQuestionByRun: async () => null,
      listActiveToolInvocations: async () => [],
      cancelPendingApprovalsAtomic: async () => undefined,
      transitionRunStatus: async (input: { toStatus: string; patch?: { errorReason?: string } }) => {
        transitions.push({ toStatus: input.toStatus, errorReason: input.patch?.errorReason })
        run.status = input.toStatus as Run['status']
        run.errorReason = input.patch?.errorReason ?? null
        return run
      },
    } as unknown as SessionStore

    const resumeSpy = vi.fn()
    const runtime = {
      resume: resumeSpy,
      getActiveWorkSummary: () => ({ sideEffectingTools: 0 }),
    } as unknown as TaskRuntime
    const agents: AgentCatalog = {
      get: () => ({ id: 'main', name: 'Main', modelId: 'openai/gpt-5', workspace: '/tmp', accessMode: 'auto' }),
      has: () => true,
      values: () => [].values(),
    }

    const recovery = new PiRecoveryService(
      store,
      runtime,
      agents,
      {} as PiToolRuntime,
      undefined,
      undefined,
      undefined,
      async () => ({
        allowResume: false,
        errorReason: 'BACKUP_RESTORED',
        errorDetails: '全量备份恢复后已自动暂停，禁止自动接续',
      }),
    )

    const prepared = await recovery.prepareStartupRecovery()
    expect(prepared.resumeQueue).toHaveLength(0)
    expect(resumeSpy).not.toHaveBeenCalled()
    expect(transitions).toEqual([{ toStatus: 'failed', errorReason: 'BACKUP_RESTORED' }])
  })

  it('validates input bounds and abort signal in PiAutomationDraftOptimizer without invoking tools', async () => {
    const models = {
      resolve: vi.fn(async () => {
        throw Object.assign(new Error('MODEL_NOT_FOUND'), { code: 'MODEL_NOT_FOUND' })
      }),
      hasModel: () => false,
    } as unknown as PiModelResolver

    const optimizer = new PiAutomationDraftOptimizer(models, '/tmp/nonexistent-config')

    // 空白描述拒绝
    await expect(optimizer.optimize({
      modelId: 'openai/gpt-5',
      title: '标题',
      description: '   ',
    })).rejects.toThrow()

    // 超长描述（> 16k）拒绝
    await expect(optimizer.optimize({
      modelId: 'openai/gpt-5',
      title: '标题',
      description: 'a'.repeat(17_000),
    })).rejects.toThrow()

    // 已取消 signal 立即拒绝
    const controller = new AbortController()
    controller.abort()
    await expect(optimizer.optimize({
      modelId: 'openai/gpt-5',
      title: '标题',
      description: '每天巡检日志',
    }, controller.signal)).rejects.toThrow()
  })
})

import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { buildKeikoSessionKey, DEFAULT_AGENT_LIMITS, type ConversationReadSnapshot, type Session, type SessionStore, type ToolInvocationRecord } from '@keiko/protocol'
import type { SessionDiagnosticPage } from '@keiko/protocol/gateway'
import { registerGatewayResponses } from '../src/transport/http/response.js'
import { registerSessionRoutes } from '../src/transport/http/routes/sessions.js'

it('导出已保存的对话、工具父子关系与授权，并仅返回诊断字段', async () => {
  const createdAt = '2026-01-01T00:00:00.000Z'
  const session: Session = {
    id: 'session-1', agentId: 'main', projectId: 'project-1', sessionKey: buildKeikoSessionKey('main', 'route-1'),
    mode: 'normal', status: 'active', createdAt,
  }
  const runId = 'run-1'
  const parent: ToolInvocationRecord = {
    id: 'internal-parent', runId, eventId: 'event-1', parentInvocationId: null, toolCallId: 'script',
    name: 'codemode', toolVersion: 'builtin', arguments: '{}', status: 'succeeded', createdAt, updatedAt: createdAt,
  }
  const child: ToolInvocationRecord = {
    ...parent, id: 'internal-child', eventId: 'event-2', parentInvocationId: parent.id, parentToolCallId: parent.toolCallId,
    toolCallId: 'git-status', name: 'bash', arguments: JSON.stringify({ command: 'git status --short --branch' }), status: 'failed',
    authorization: { mode: 'full', action: 'allow', source: 'full_mode', reasons: ['full_access_mode'], requestHash: 'internal-hash' },
    result: { toolCallId: 'git-status', status: 'failed', output: 'No such file or directory',
      durationMs: 4, isTruncated: false, errorCode: 'TOOL_EXECUTION_FAILED',
      fileChange: { path: '/workspace/repo/file', kind: 'added', additions: 1, deletions: 0,
        patch: '+file contents', patchTruncated: false } },
  }
  const snapshot: ConversationReadSnapshot = {
    session, modelId: 'provider/model', contextWindow: null, activeRunId: null, nextCursor: 'older', currentTaskGroup: null,
    inputQueue: { sessionId: session.id, revision: 0, pausedReason: null, inputs: [], activeRunId: null },
    runs: [{
      run: { id: runId, sessionId: session.id, agentId: session.agentId, status: 'completed', input: '检查仓库',
        modelTurns: 1, createdAt, updatedAt: createdAt, result: '目录不可见', errorReason: null,
        execution: { version: 1, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey, origin: { kind: 'local' } } },
      messages: [{ id: 'reply', sessionId: session.id, runId, recordId: '3', role: 'assistant', content: '目录不可见', createdAt }],
      events: [
        { runId, seq: 1, type: 'model.reasoning_delta', data: { delta: '检查命令的执行目录' }, timestamp: createdAt },
        { runId, seq: 2, type: 'message.committed', data: { messageId: 'reply' }, timestamp: createdAt },
      ],
      tools: [parent, child], pendingApproval: null,
    }],
  }
  const getConversationSnapshot = vi.fn<SessionStore['getConversationSnapshot']>().mockResolvedValue(snapshot)
  const getProject = vi.fn<SessionStore['getProject']>().mockResolvedValue({
    id: 'project-1', name: 'repo', directory: '/workspace/repo', createdAt, updatedAt: createdAt,
  })
  const app = Fastify()
  try {
    registerGatewayResponses(app)
    registerSessionRoutes(app, {
      store: { getConversationSnapshot, getProject } as unknown as SessionStore,
      agentConfig: { id: 'main', modelId: 'provider/model', workspace: '/workspace/default', accessMode: 'full', limits: DEFAULT_AGENT_LIMITS },
    })
    const response = await app.inject({ method: 'GET', url: '/v1/sessions/session-1/diagnostics?before=cursor&limit=2' })
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(getConversationSnapshot).toHaveBeenCalledWith(session.id, 'cursor', 2)
    const { data } = response.json<{ data: SessionDiagnosticPage }>()
    expect(data.session).toMatchObject({ configuredWorkingDirectory: '/workspace/repo', workDirectory: null,
      permissionMode: null, effectivePermissionMode: 'full', modelId: 'provider/model' })
    expect(data.session).not.toHaveProperty('sessionKey')
    expect(data.nextCursor).toBe('older')
    expect(data.runs[0]).toMatchObject({ origin: 'local', messages: [{ content: '目录不可见' }], reasoning: ['检查命令的执行目录'] })
    expect(data.runs[0]?.tools.map((tool) => tool.name)).toEqual(['codemode', 'bash'])
    expect(data.runs[0]?.tools[1]).toMatchObject({ parentToolCallId: 'script',
      arguments: { command: 'git status --short --branch' },
      authorization: { mode: 'full', action: 'allow', source: 'full_mode', reasons: ['full_access_mode'] },
      result: { status: 'failed', output: 'No such file or directory', errorCode: 'TOOL_EXECUTION_FAILED' } })
    for (const content of ['internal-parent', 'internal-child', 'internal-hash', '+file contents']) {
      expect(response.body).not.toContain(content)
    }
  } finally {
    await app.close()
  }
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_AGENT_LIMITS,
  type AgentConfig,
  type FileAttachment,
  type SandboxCapabilitySummary,
} from '@keiko/protocol'
import {
  AgentConfigurationService,
  buildAgentSummaryView,
} from '../src/infrastructure/agent-configuration-service.js'
import { AgentHistoryService } from '../src/infrastructure/agent-history-service.js'
import { AgentMemoryStore } from '../src/infrastructure/agent-memory-store.js'
import { AgentProfileStore } from '../src/infrastructure/agent-profile-store.js'
import { AgentStoreManager } from '../src/infrastructure/database/agent-store-manager.js'
import { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { PiConversationStore } from '@keiko/pi-runtime'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'
import { StorageInstanceLock } from '../src/infrastructure/instance-lock.js'
import {
  SandboxCapabilityService,
  formatPlatformUnsupportedMessage,
} from '../src/infrastructure/sandbox/capability-service.js'
import { SandboxFileStore } from '../src/infrastructure/sandbox/sandbox-file-store.js'
import { buildLinuxX64SeccompBpf } from '../src/infrastructure/sandbox/seccomp-bpf.js'
import { createLocalSession } from '../src/infrastructure/session-creation.js'
import {
  SettingsManager,
  computeAgentRevision,
  validateSettingsSchema,
} from '../src/infrastructure/settings-manager.js'
import {
  initializeStorageDirectories,
  resolveStoragePaths,
} from '../src/infrastructure/storage-path.js'
import { resolveDirectoryAccessMode } from '../src/transport/http/directory-access.js'
import { KeikoApp } from '../src/app.js'

const tempDirs: string[] = []

function createTempDir(prefix = 'keiko-sandbox-test-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Sandbox capability detection and cBPF seccomp generator', () => {
  it('reports platform_unsupported on darwin and win32 without invoking Linux probes', async () => {
    const probeRunner = vi.fn()

    const mac = new SandboxCapabilityService({ enabled: true }, { platform: 'darwin', arch: 'arm64', probeRunner })
    const macSummary = await mac.initialize()
    expect(macSummary.available).toBe(false)
    expect(macSummary.status).toBe('platform_unsupported')
    expect(macSummary.platform).toBe('darwin')
    expect(macSummary.reasonCode).toBe('SANDBOX_PLATFORM_UNSUPPORTED')
    expect(macSummary.message).toBe('沙盒仅支持 Linux，当前服务运行在 macOS。')
    expect(probeRunner).not.toHaveBeenCalled()
    expect(() => mac.assertAvailable()).toThrowError(/macOS/)

    const win = new SandboxCapabilityService({ enabled: true }, { platform: 'win32', arch: 'x64', probeRunner })
    const winSummary = await win.initialize()
    expect(winSummary.available).toBe(false)
    expect(winSummary.status).toBe('platform_unsupported')
    expect(winSummary.message).toBe('沙盒仅支持 Linux，当前服务运行在 Windows。')
    expect(formatPlatformUnsupportedMessage('other')).toBe('沙盒仅支持 Linux。')
    expect(probeRunner).not.toHaveBeenCalled()
  })

  it('guards Linux disabled, unsupported arch, and probe pass/fail states without leaking host paths', async () => {
    const probeRunner = vi.fn()

    const disabled = new SandboxCapabilityService({ enabled: false }, { platform: 'linux', arch: 'x64', probeRunner })
    expect((await disabled.initialize()).status).toBe('disabled')
    expect(probeRunner).not.toHaveBeenCalled()

    const arm = new SandboxCapabilityService({ enabled: true }, { platform: 'linux', arch: 'arm64', probeRunner })
    const armSummary = await arm.initialize()
    expect(armSummary.status).toBe('arch_unsupported')
    expect(armSummary.reasonCode).toBe('SANDBOX_ARCH_UNSUPPORTED')
    expect(probeRunner).not.toHaveBeenCalled()

    probeRunner.mockResolvedValueOnce({ ok: true })
    const okService = new SandboxCapabilityService(
      { enabled: true, bwrapPath: '/opt/secret-host/bin/bwrap' },
      { platform: 'linux', arch: 'x64', resources: { effectiveCpus: 4, effectiveMemoryBytes: 8 * 1024 ** 3 }, probeRunner },
    )
    const okSummary: SandboxCapabilitySummary = await okService.initialize()
    expect(okSummary.available).toBe(true)
    expect(okSummary.status).toBe('available')
    expect(okSummary.effectiveLimits?.maxConcurrentExecutions).toBe(4)
    expect(JSON.stringify(okSummary)).not.toContain('/opt/secret-host')
    expect(() => okService.assertAvailable()).not.toThrow()

    probeRunner.mockResolvedValueOnce({
      ok: false,
      reasonCode: 'SANDBOX_USERNS_RESTRICTED',
      message: 'Linux 用户命名空间受限',
    })
    const failService = new SandboxCapabilityService({ enabled: true }, { platform: 'linux', arch: 'x64', probeRunner })
    const failSummary = await failService.initialize()
    expect(failSummary.available).toBe(false)
    expect(failSummary.status).toBe('probe_failed')
    expect(failSummary.reasonCode).toBe('SANDBOX_USERNS_RESTRICTED')
    expect(() => failService.assertAvailable()).toThrowError(/用户命名空间/)
  })

  it('builds a deterministic, 8-byte-aligned Linux x86_64 cBPF seccomp filter', () => {
    const bpf = buildLinuxX64SeccompBpf()
    expect(bpf.byteLength).toBeGreaterThan(64)
    expect(bpf.byteLength % 8).toBe(0)
    // 首条指令加载 seccomp_data.arch (offset 4)
    expect(bpf.readUInt16LE(0)).toBe(0x20)
    expect(bpf.readUInt32LE(4)).toBe(4)
    // 校验包含 AUDIT_ARCH_X86_64 (0xc000003e)
    expect(bpf.readUInt32LE(12)).toBe(0xc000003e)
    // 确定性输出
    expect(Buffer.compare(bpf, buildLinuxX64SeccompBpf())).toBe(0)
  })
})

describe('Sandbox settings, agent configuration, and migrated sandbox preservation', () => {
  it('validates sandbox settings and preserves legacy host agent revision hash', () => {
    validateSettingsSchema({
      version: 1,
      sandbox: { enabled: true, maxConcurrentExecutions: 2, maxResidentInterpreters: 4, scriptTimeoutMs: 60_000 },
      agents: [{ id: 'analyst', executionMode: 'sandbox', toolCapabilities: { mcp: true, question: false } }],
    })
    expect(() => validateSettingsSchema({ version: 1, sandbox: { enabled: 'yes' } })).toThrow()
    expect(() => validateSettingsSchema({ version: 1, sandbox: { unknownField: 1 } })).toThrow()
    expect(() => validateSettingsSchema({ version: 1, agents: [{ id: 'a1', executionMode: 'docker' }] })).toThrow()

    const legacyHost: AgentConfig = { id: 'main', name: 'Main', modelId: 'p/m', workspace: '/w', accessMode: 'auto' }
    const explicitHost: AgentConfig = { ...legacyHost, executionMode: 'host' }
    expect(computeAgentRevision(explicitHost)).toBe(computeAgentRevision(legacyHost))
  })

  it('enforces capability checks on create/switch while preserving migrated sandbox config across unrelated edits', () => {
    const dir = createTempDir()
    const settingsFile = path.join(dir, 'keiko.json')
    const settings = new SettingsManager(settingsFile)
    const profiles = new AgentProfileStore(path.join(dir, 'agents'))

    // 预置一个从 Linux 迁移到 macOS 的既有沙盒智能体
    settings.saveSettings({
      version: 1,
      defaultAgentId: 'main',
      agents: [
        { id: 'main', name: 'Main', accessMode: 'auto', executionMode: 'host' },
        { id: 'analyst', name: 'Analyst', accessMode: 'auto', executionMode: 'sandbox' },
      ],
    })

    const agents = new Map<string, AgentConfig>([
      ['main', { id: 'main', name: 'Main', modelId: '', accessMode: 'auto', executionMode: 'host', limits: DEFAULT_AGENT_LIMITS }],
      ['analyst', { id: 'analyst', name: 'Analyst', modelId: '', accessMode: 'auto', executionMode: 'sandbox', limits: DEFAULT_AGENT_LIMITS }],
    ])
    const macCapability = new SandboxCapabilityService({ enabled: true }, { platform: 'darwin', arch: 'arm64' })
    const switchedSpy = vi.fn()
    let busy = false

    const service = new AgentConfigurationService(settings, agents, undefined, new Set(), {
      defaults: { id: 'main', modelId: '', accessMode: 'auto', executionMode: 'host', limits: DEFAULT_AGENT_LIMITS },
      defaultAgentId: 'main',
      hostManaged: false,
      prepare: () => undefined,
      assertAvailable: () => undefined,
      assertDirectoryAvailable: () => undefined,
      remove: async () => { throw new Error('unused') },
      preview: async () => { throw new Error('unused') },
      sandboxCapabilities: macCapability,
      assertExecutionModeSwitchAllowed: () => {
        if (busy) throw Object.assign(new Error('busy'), { code: 'SANDBOX_AGENT_BUSY' })
      },
      onExecutionModeSwitched: switchedSpy,
    }, profiles)

    // macOS 拒绝新建沙盒智能体与 host -> sandbox 切换
    expect(() => service.create({ id: 'new-sbx', executionMode: 'sandbox' })).toThrowError(/macOS/)
    expect(() => service.update('main', { executionMode: 'sandbox' })).toThrowError(/macOS/)

    // 既有迁移沙盒智能体标记为不可用，但保留原值
    const migratedView = buildAgentSummaryView(agents.get('analyst')!, macCapability)
    expect(migratedView.executionMode).toBe('sandbox')
    expect(migratedView.executionModeAvailable).toBe(false)
    expect(migratedView.executionModeUnavailableReason).toBe('SANDBOX_PLATFORM_UNSUPPORTED')

    // 编辑名称与工具能力绝不重置 executionMode
    const renamed = service.update('analyst', { name: 'Sales Analyst', toolCapabilities: { mcp: true, question: false } })
    expect(renamed.executionMode).toBe('sandbox')
    expect(renamed.name).toBe('Sales Analyst')
    expect(renamed.executionModeAvailable).toBe(false)
    expect(agents.get('analyst')?.executionMode).toBe('sandbox')

    // 忙碌时拒绝切换模式
    busy = true
    expect(() => service.update('analyst', { executionMode: 'host' })).toThrowError(/busy/)

    // 空闲后允许显式切回本机并触发空闲解释器回收回调
    busy = false
    const downgraded = service.update('analyst', { executionMode: 'host' })
    expect(downgraded.executionMode).toBe('host')
    expect(downgraded.executionModeAvailable).toBe(true)
    expect(switchedSpy).toHaveBeenCalledWith('analyst', 'host')
  })
})

describe('Sandbox SQLite storage, file delivery, cross-session history isolation, and HTTP headers', () => {
  it('stores sandbox files in attachments table, commits atomically with tool result, and isolates history across sessions', async () => {
    const dir = createTempDir()
    const paths = resolveStoragePaths({ dataRoot: dir })
    initializeStorageDirectories(paths)
    const lock = new StorageInstanceLock(paths)
    lock.acquire()
    const globalStore = new SqliteGlobalStore(paths, lock)
    const agentStores = new AgentStoreManager(paths, ['analyst'])
    const coordinator = new StorageCoordinator()
    const conversationStore = new PiConversationStore(new SqliteConversationEntries(agentStores))
    const store = new StorageFacade(globalStore, agentStores, coordinator, () => false, undefined, () => false, conversationStore)
    store.installSessionDeletions({
      find: () => null,
      list: () => [],
      assertCreationKeyUnused: () => undefined,
      prepare: () => { throw new Error('unused') },
    })
    const fileStore = new SandboxFileStore(paths, agentStores, store, coordinator)
    store.installToolResultFileCommitter((session, stagedFileIds) =>
      fileStore.commitStagedFilesInTransaction(session, stagedFileIds),
    )

    const linuxCap = new SandboxCapabilityService(
      { enabled: true },
      { platform: 'linux', arch: 'x64', probeRunner: async () => ({ ok: true }) },
    )
    await linuxCap.initialize()

    const agent: AgentConfig = {
      id: 'analyst',
      name: 'Analyst',
      modelId: 'openai/gpt-5',
      accessMode: 'auto',
      executionMode: 'sandbox',
      limits: DEFAULT_AGENT_LIMITS,
    }
    const agents = new Map<string, AgentConfig>([['analyst', agent]])

    try {
      // 1. 创建会话自动继承 sandbox，拒绝客户端覆盖或宿主目录/项目参数
      await expect(createLocalSession(
        { store, agentConfig: agent, agents, sandboxCapabilities: linuxCap },
        { agentId: 'analyst', executionMode: 'host' } as unknown as Parameters<typeof createLocalSession>[1],
      )).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })

      await expect(createLocalSession(
        { store, agentConfig: agent, agents, sandboxCapabilities: linuxCap },
        { agentId: 'analyst', workDirectory: '/tmp' },
      )).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })

      const s1 = (await createLocalSession(
        { store, agentConfig: agent, agents, sandboxCapabilities: linuxCap },
        { agentId: 'analyst' },
      )).session
      const s2 = (await createLocalSession(
        { store, agentConfig: agent, agents, sandboxCapabilities: linuxCap },
        { agentId: 'analyst' },
      )).session
      expect(s1.executionMode).toBe('sandbox')
      expect(s2.executionMode).toBe('sandbox')

      // 沙盒会话/智能体拒绝目录浏览接口
      await expect(resolveDirectoryAccessMode(agent, store, { sessionId: s1.id })).rejects.toMatchObject({
        code: 'PATH_FORBIDDEN',
      })

      // 2. 上传文件并验证幂等键去重、内容读取与表复用
      const uploaded = await fileStore.uploadFile({
        sessionId: s1.id,
        fileName: 'sales.csv',
        mimeType: 'text/csv',
        bytes: Buffer.from('region,amount\nEast,100\n', 'utf8'),
        idempotencyKey: 'idem-upload-1',
      })
      expect(uploaded.id.startsWith('fil_')).toBe(true)
      expect(uploaded.kind).toBe('file')
      expect(uploaded.virtualPath).toBe('/inputs/sales.csv')

      const deduped = await fileStore.uploadFile({
        sessionId: s1.id,
        fileName: 'sales.csv',
        mimeType: 'text/csv',
        bytes: Buffer.from('region,amount\nEast,100\n', 'utf8'),
        idempotencyKey: 'idem-upload-1',
      })
      expect(deduped.id).toBe(uploaded.id)

      // 不同内容复用同一幂等键被拒绝
      await expect(fileStore.uploadFile({
        sessionId: s1.id,
        fileName: 'sales.csv',
        mimeType: 'text/csv',
        bytes: Buffer.from('region,amount\nWest,200\n', 'utf8'),
        idempotencyKey: 'idem-upload-1',
      })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

      // S2 看不到 S1 的文件
      expect(await fileStore.listFiles(s2.id)).toHaveLength(0)

      // 3. MCP 暂存结果在工具结果事务内原子发布，普通只读目录才可见
      const runId = 'run_tx_1'
      const now = new Date().toISOString()
      await store.createRunAtomic({
        run: {
          id: runId,
          sessionId: s1.id,
          agentId: 'analyst',
          status: 'running',
          input: 'S1_SECRET_MARKER_ALPHA',
          execution: { version: 1, baseSessionKey: s1.sessionKey, runtimeKey: s1.sessionKey, origin: { kind: 'local' } },
          modelTurns: 0,
          createdAt: now,
          updatedAt: now,
          result: null,
          errorReason: null,
        },
        config: {
          agentId: 'analyst',
          executionMode: 'sandbox',
          modelId: 'openai/gpt-5',
          modelConfigFingerprint: 'fp',
          systemPrompt: '',
          accessPolicy: { version: 1, mode: 'auto', rulesVersion: 'v1' },
          workingDirectory: { path: null, workDirectory: null },
          resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
          toolVersions: {},
          execution: { version: 1, baseSessionKey: s1.sessionKey, runtimeKey: s1.sessionKey, origin: { kind: 'local' } },
          limits: DEFAULT_AGENT_LIMITS,
        },
        userMessage: { id: 'msg_u1', sessionId: s1.id, runId, recordId: '0', role: 'user', content: 'S1_SECRET_MARKER_ALPHA', createdAt: now },
        createdEvent: { runId, seq: 1, type: 'run.created', timestamp: now, data: { runId, sessionId: s1.id } },
      })
      const manager = await conversationStore.open(s1, '/empty', runId)
      manager.appendMessage({
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc_mcp_1', name: 'mcp/sales/query', arguments: {} }],
        api: 'openai-responses',
        provider: 'openai',
        model: 'gpt-5',
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: Date.parse(now),
      })
      await store.saveMessageAtomic(
        {
          id: 'msg_a1',
          sessionId: s1.id,
          runId,
          recordId: '0',
          role: 'assistant',
          content: '',
          toolCalls: [{ toolCallId: 'tc_mcp_1', name: 'mcp/sales/query', arguments: '{}' }],
          createdAt: now,
        },
        { runId, seq: 0, type: 'message.committed', timestamp: now, data: { messageId: 'msg_a1' } },
        { requireNative: true },
      )
      await store.recordToolInvocation({
        runId,
        toolCallId: 'tc_mcp_1',
        name: 'mcp/sales/query',
        arguments: '{}',
        status: 'running',
      })
      const staged = await fileStore.stageMcpStructuredResult({
        agentId: 'analyst',
        sessionId: s1.id,
        runId,
        toolCallId: 'tc_mcp_1',
        serverId: 'sales',
        toolName: 'query',
        value: { rows: [{ region: 'East', revenue: 500 }] },
      })
      // 尚未提交前 listFiles 不可见
      expect((await fileStore.listFiles(s1.id)).some((f) => f.id === staged.fileId)).toBe(false)

      const committedResult = await store.saveToolResultAtomic({
        runId,
        toolCallId: 'tc_mcp_1',
        result: {
          toolCallId: 'tc_mcp_1',
          status: 'succeeded',
          output: 'delivered',
          isTruncated: false,
          durationMs: 10,
          stagedFileIds: [staged.fileId],
        },
        toolMessage: { id: 'msg_t1', sessionId: s1.id, runId, recordId: '0', role: 'tool', content: 'delivered', toolCallId: 'tc_mcp_1', createdAt: now },
        event: { runId, seq: 0, type: 'tool.finished', timestamp: now, data: { toolCallId: 'tc_mcp_1', status: 'succeeded' } },
      })
      expect(committedResult.stagedFileIds).toBeUndefined()
      const fileAtt = committedResult.attachments?.find((a): a is FileAttachment => 'kind' in a && a.kind === 'file')
      expect(fileAtt?.id).toBe(staged.fileId)
      expect((await fileStore.listFiles(s1.id)).some((f) => f.id === staged.fileId)).toBe(true)

      // 4. 跨会话历史隔离：S1 完结后，S2 的 memory_search(history) 绝不能召回 S1 内容
      await store.transitionRunStatus({
        runId,
        fromStatuses: ['running'],
        toStatus: 'completed',
        event: { runId, seq: 0, type: 'run.completed', timestamp: now, data: { result: 'done' } },
      })
      const profiles = new AgentProfileStore(paths.agentsPath)
      profiles.ensureAndLoad('analyst')
      const memoryStore = new AgentMemoryStore(paths.agentsPath, agents, profiles, () => 'UTC')
      const historyService = new AgentHistoryService(memoryStore, store, agents)

      // 未绑定 runtimeKey 的历史查询跳过沙盒会话
      const globalHistory = await store.historySessions({ agentId: 'analyst', limit: 20 })
      expect(globalHistory).toHaveLength(0)

      // S2 即使显式传 sessionId=s1.id 也不能召回 S1 的历史消息
      const guard = { signal: new AbortController().signal, deadline: new Date(Date.now() + 5000).toISOString(), maxOutputBytes: 8192, validate: async () => undefined }
      const s2Search = await historyService.searchHistory(
        { agentId: 'analyst', runtimeKey: s2.sessionKey, workingDirectory: null, historyAllowed: true },
        { query: 'S1_SECRET_MARKER_ALPHA', sessionId: s1.id },
        guard,
      )
      expect(s2Search.matches).toHaveLength(0)

      // S1 自身（runtimeKey === s1.sessionKey）可以召回本会话历史
      const s1Search = await historyService.searchHistory(
        { agentId: 'analyst', runtimeKey: s1.sessionKey, workingDirectory: null, historyAllowed: true },
        { query: 'S1_SECRET_MARKER_ALPHA', sessionId: s1.id },
        guard,
      )
      expect(s1Search.matches).toHaveLength(1)
    } finally {
      agentStores.close()
      globalStore.close()
      lock.release()
    }
  })

  it('serves sandbox file upload/list/download over HTTP with strict attachment & sandbox CSP headers', async () => {
    const dir = createTempDir('keiko-sandbox-http-')
    const linuxCap = new SandboxCapabilityService(
      { enabled: true },
      { platform: 'linux', arch: 'x64', probeRunner: async () => ({ ok: true }) },
    )
    const app = new KeikoApp({
      dataRoot: dir,
      requireAuth: false,
      sandboxCapabilities: linuxCap,
      agents: [{ id: 'analyst', name: 'Analyst', executionMode: 'sandbox' }],
      defaultAgentId: 'analyst',
    })
    const { server } = await app.start(0, '127.0.0.1')
    try {
      const statusRes = await server.inject({ method: 'GET', url: '/v1/gateway/status' })
      expect(statusRes.statusCode).toBe(200)
      const statusBody = statusRes.json().data
      expect(statusBody.platform).toBe('linux')
      expect(statusBody.sandbox.available).toBe(true)
      expect(statusBody.capabilities).toContain('sandbox-execution')

      const createRes = await server.inject({
        method: 'POST',
        url: '/v1/sessions',
        payload: { agentId: 'analyst' },
      })
      expect(createRes.statusCode).toBe(201)
      const session = createRes.json().data.session
      expect(session.executionMode).toBe('sandbox')

      const htmlPayload = Buffer.from('<html><body><script>alert(1)</script>Report</body></html>', 'utf8')
      const uploadRes = await server.inject({
        method: 'POST',
        url: `/v1/sessions/${session.id}/files`,
        headers: {
          'content-type': 'text/html',
          'x-keiko-file-name': encodeURIComponent('sales-report.html'),
          'idempotency-key': 'http-file-1',
        },
        payload: htmlPayload,
      })
      expect(uploadRes.statusCode).toBe(201)
      const uploadedFile = uploadRes.json().data.file as FileAttachment
      expect(uploadedFile.id.startsWith('fil_')).toBe(true)

      const listRes = await server.inject({
        method: 'GET',
        url: `/v1/sessions/${session.id}/files`,
      })
      expect(listRes.statusCode).toBe(200)
      expect(listRes.json().data.files).toHaveLength(1)

      const downloadRes = await server.inject({
        method: 'GET',
        url: `/v1/sessions/${session.id}/attachments/${uploadedFile.id}/content`,
      })
      expect(downloadRes.statusCode).toBe(200)
      expect(downloadRes.headers['content-disposition']).toContain('attachment;')
      expect(downloadRes.headers['x-content-type-options']).toBe('nosniff')
      expect(downloadRes.headers['content-security-policy']).toBe('sandbox')
      expect(downloadRes.rawPayload.toString('utf8')).toContain('Report')
    } finally {
      await app.stop()
    }
  })
})

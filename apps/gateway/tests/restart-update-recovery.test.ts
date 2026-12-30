import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildKeikoSessionKey,
  type Approval,
  type Run,
  type RunQuestion,
  type SessionStore,
  type TaskRuntime,
} from '@keiko/protocol'
import type { KeikoUpdateActiveWorkSummary } from '@keiko/protocol/gateway'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { createGatewayTokenPrincipal } from '../src/infrastructure/rbac/auth-service.js'
import { GatewayServiceManager } from '../src/infrastructure/service-manager/index.js'
import { parseInstalledDefinition } from '../src/infrastructure/service-manager/installed-config.js'
import type { SystemSettingsService } from '../src/infrastructure/system-settings-service.js'
import { WebUpdateService } from '../src/infrastructure/web-update-service.js'
import { writeUpdateJson } from '../src/infrastructure/web-update-state.js'
import { buildServer, type ServerDependencies } from '../src/transport/http/server.js'

const apps: FastifyInstance[] = []
const dbs: Database.Database[] = []
const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-restart-recovery-')))
  tempDirs.push(dir)
  return dir
}

function createInputsDb() {
  const db = new Database(':memory:')
  dbs.push(db)
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, session_key TEXT NOT NULL);
  INSERT INTO sessions(id, session_key) VALUES ('session-1', '${buildKeikoSessionKey('main', 'session-1')}');
  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER,
    type TEXT NOT NULL, data_id TEXT, timestamp TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
  CREATE TABLE channel_inbox_messages (id TEXT PRIMARY KEY, message_kind TEXT NOT NULL, event_id INTEGER, session_id TEXT);
  CREATE TABLE attachments (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL);`)
  return { db, repository: new SqliteSessionInputs(db) }
}

function insertRunCreatedEvent(db: Database.Database, runId: string, sessionId = 'session-1'): string {
  db.prepare('INSERT INTO runs(id,session_id) VALUES (?,?)').run(runId, sessionId)
  const inserted = db.prepare(`INSERT INTO run_events(session_id,run_id,seq,type,timestamp,data)
    VALUES (?,?,1,'run.created','2026-12-22T00:00:00.000Z','{}')`).run(sessionId, runId)
  return String(inserted.lastInsertRowid)
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('SqliteSessionInputs graceful shutdown vs crash recovery', () => {
  it('releases undelivered local queue and steer items without pausing on graceful shutdown', () => {
    const { db, repository } = createInputsDb()
    const t0 = '2026-12-22T00:00:00.000Z'
    const ref = db.transaction(() => repository.enqueue('session-1', { input: '优雅停机引导' }, 'steer-key', 20, t0))()
    db.transaction(() => {
      const eventRef = insertRunCreatedEvent(db, 'run-graceful')
      repository.claim(ref, repository.get(ref, 'session-1').record.revision, { runId: 'run-graceful', eventRef })
    })()

    // 计划内停机（shutdown: true）释放未送达的本地 steer，不置 INPUT_FAILED 暂停，供重启后自动接续
    db.transaction(() => repository.releaseRun('run-graceful', { shutdown: true }))()
    expect(repository.get(ref, 'session-1').record).toMatchObject({ state: 'queued', delivery: 'queue', runId: null })
    expect(repository.queue('session-1')?.pausedReason).toBeNull()
    expect(repository.countPendingDispatchInputs()).toBe(1)
  })

  it('releases unstarted queue items on startup recover() without pausing, while pausing crash-unknown local steer', () => {
    const { db, repository } = createInputsDb()
    const t0 = Date.parse('2026-12-22T00:00:00.000Z')
    const queueRef = db.transaction(() => repository.enqueue('session-1', { input: '排队消息' }, 'q-key', 20, new Date(t0).toISOString()))()
    // 认领为普通队列分发（未创建新 Run 即停机）
    const claimed = db.transaction(() => repository.claimDebounced('session-1', new Date(t0 + 2_000).toISOString()))()
    expect(claimed?.ref).toBe(queueRef)

    db.transaction(() => repository.recover())()
    expect(repository.get(queueRef, 'session-1').record).toMatchObject({ state: 'queued', delivery: 'queue' })
    expect(repository.queue('session-1')?.pausedReason).toBeNull()

    // 异常崩溃遗留的本地 steer（未经过优雅停机 releaseRun）仍保守暂停队列
    const steerRef = db.transaction(() => repository.enqueue('session-1', { input: '崩溃引导' }, 's-key', 20, new Date(t0 + 3_000).toISOString()))()
    db.transaction(() => {
      const eventRef = insertRunCreatedEvent(db, 'run-crash')
      repository.claim(steerRef, repository.get(steerRef, 'session-1').record.revision, { runId: 'run-crash', eventRef })
    })()
    db.transaction(() => repository.recover())()
    expect(repository.get(steerRef, 'session-1').record).toMatchObject({ state: 'queued', delivery: 'queue' })
    expect(repository.queue('session-1')?.pausedReason).toBe('INPUT_FAILED')
  })
})

describe('HTTP routes wake waiting_input runs and cancel approval expiry timers', () => {
  async function createRouteApp(overrides: {
    store: Partial<SessionStore>
    runtime: Partial<TaskRuntime>
    onApprovalResolved?: (approvalId: string) => void
  }) {
    const principal = createGatewayTokenPrincipal()
    const deps = {
      store: overrides.store as SessionStore,
      runtime: overrides.runtime as TaskRuntime,
      agents: { get: () => undefined, list: () => [], has: () => false },
      workspace: {},
      config: {
        isReady: () => true,
        isUpdating: () => false,
        authService: { authenticateBearerToken: (token: string) => (token === 'test-token' ? principal : null) },
      },
      onApprovalResolved: overrides.onApprovalResolved,
    } as unknown as ServerDependencies
    const app = await buildServer(deps)
    apps.push(app)
    return app
  }

  it('POST /v1/runs/:runId/questions/:questionId/answer invokes runtime.resume to wake post-restart waiting_input runs', async () => {
    const question: RunQuestion = {
      id: 'q_1',
      runId: 'run_q_1',
      toolCallId: 'call_q_1',
      questions: [{ id: 'item_1', header: '方案', prompt: '选择方案', kind: 'single', options: [{ id: 'opt_a', label: 'A' }] }],
      status: 'pending',
      answers: null,
      createdAt: '2026-12-22T00:00:00.000Z',
      resolvedAt: null,
    }
    const resolvedQuestion: RunQuestion = {
      ...question,
      status: 'answered',
      answers: [{ questionId: 'item_1', selectedOptionIds: ['opt_a'], text: 'A' }],
      resolvedAt: '2026-12-22T00:01:00.000Z',
    }
    const resume = vi.fn(async () => ({ id: 'run_q_1', sessionId: 'sess_1', status: 'running' as const }))
    const app = await createRouteApp({
      store: {
        getRun: vi.fn(async () => ({ execution: { origin: { kind: 'local' } } }) as Run),
        getQuestion: vi.fn(async () => question),
        resolveQuestionAtomic: vi.fn(async () => resolvedQuestion),
      },
      runtime: { resume },
    })

    const res = await app.inject({
      method: 'POST',
      url: '/v1/runs/run_q_1/questions/q_1/answer',
      headers: { authorization: 'Bearer test-token' },
      payload: { action: 'answer', answers: [{ questionId: 'item_1', selectedOptionIds: ['opt_a'], text: 'A' }] },
    })
    expect(res.statusCode).toBe(200)
    expect(resume).toHaveBeenCalledWith('run_q_1')
  })

  it('POST /v1/approvals/:approvalId/decision notifies onApprovalResolved and resumes the run', async () => {
    const approval: Approval = {
      id: 'appr_1',
      runId: 'run_appr_1',
      toolCallId: 'call_write_1',
      toolName: 'write',
      argumentsSummary: 'path=a.txt',
      status: 'pending',
      createdAt: '2026-12-22T00:00:00.000Z',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      resolvedAt: null,
    }
    const run: Run = {
      id: 'run_appr_1',
      sessionId: 'sess_1',
      agentId: 'main',
      input: 'write file',
      status: 'waiting_approval',
      execution: {
        version: 1,
        baseSessionKey: buildKeikoSessionKey('main', 'keiko', 'desktop', 'local', 'route-1'),
        runtimeKey: buildKeikoSessionKey('main', 'keiko', 'desktop', 'local', 'route-1'),
        origin: { kind: 'local' },
      },
      modelTurns: 1,
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
      result: null,
      errorReason: null,
    }
    const onApprovalResolved = vi.fn()
    const resume = vi.fn(async () => ({ id: run.id, sessionId: run.sessionId, status: 'running' as const }))
    const waitForExecution = vi.fn(async () => undefined)
    const app = await createRouteApp({
      store: {
        getApproval: vi.fn(async () => approval),
        getRun: vi.fn(async () => run),
        assertSessionUsable: vi.fn(async () => undefined),
        resolveApprovalAtomic: vi.fn(async () => ({ ...approval, status: 'approved' as const, resolvedAt: new Date().toISOString() })),
      },
      runtime: { resume, waitForExecution },
      onApprovalResolved,
    })

    const res = await app.inject({
      method: 'POST',
      url: '/v1/approvals/appr_1/decision',
      headers: { authorization: 'Bearer test-token' },
      payload: { decision: 'approve' },
    })
    expect(res.statusCode).toBe(200)
    expect(onApprovalResolved).toHaveBeenCalledWith('appr_1')
    expect(resume).toHaveBeenCalledWith('run_appr_1')
  })
})

describe('WebUpdateService activeWork reporting and non-stop drain revert', () => {
  it('returns activeWork in status() and reverts safe-point drain if a failed update exits without stopping Gateway', async () => {
    const root = createTempDir()
    const dataRoot = path.join(root, 'data')
    const activeWork: KeikoUpdateActiveWorkSummary = {
      resumableRuns: 2,
      waitingApprovalRuns: 1,
      waitingInputRuns: 1,
      inFlightSideEffectTools: 1,
      queuedInputs: 3,
      blockingJobs: 0,
    }
    const onDrainRevert = vi.fn()
    const service = new WebUpdateService(
      dataRoot,
      '0.3.0',
      {} as SystemSettingsService,
      async () => undefined,
      {
        inspectActiveWork: async () => activeWork,
        onDrainRevert,
      },
    )

    const initial = await service.status()
    expect(initial.activeWork).toEqual(activeWork)

    // 模拟已触发过更新软排空，但独立更新任务下载失败退出（未重启 Gateway）
    ;(service as unknown as { drainedForUpdate: boolean }).drainedForUpdate = true
    writeUpdateJson(path.join(dataRoot, 'runtime/web-update.json'), {
      version: 1,
      id: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'upd-1',
      channel: 'stable',
      registry: 'https://releases.example.com/',
      previousGatewayVersion: '0.3.0',
      targetVersion: '0.3.1',
      startedAt: '2026-12-22T00:00:00.000Z',
      finishedAt: '2026-12-22T00:00:10.000Z',
      state: 'failed',
      processes: [],
      pendingSpawns: [],
      progress: [{ stage: 'preparing', startedAt: '2026-12-22T00:00:00.000Z' }],
      error: { code: 'DOWNLOAD_FAILED', message: 'network timeout' },
    })

    const afterFailure = await service.status()
    expect(afterFailure.active).toBe(false)
    expect(service.isBlocked()).toBe(false)
    expect(onDrainRevert).toHaveBeenCalledTimes(1)
  })
})

describe('parseInstalledDefinition graceful stop timeout compatibility', () => {
  const baseLaunchArgs = [
    'gateway', 'run',
    '--data-root', '/tmp/keiko-data',
    '--env', 'production',
    '--host', '127.0.0.1',
    '--port', '16369',
    '--token-file', '/tmp/keiko-data/config/gateway-token',
  ]

  it('accepts legacy and updated macOS LaunchAgent ExitTimeOut=30 while rejecting custom values', () => {
    const basePlist = {
      KeikoManaged: true,
      Label: 'com.keiko.gateway',
      ProgramArguments: ['/usr/local/bin/keiko', ...baseLaunchArgs],
      EnvironmentVariables: {
        KEIKO_HOME: '/tmp/keiko-data',
        KEIKO_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '16369',
        KEIKO_GATEWAY_TOKEN_FILE: '/tmp/keiko-data/config/gateway-token',
      },
      RunAtLoad: true,
      KeepAlive: true,
    }
    expect(() => parseInstalledDefinition('darwin', '', false, basePlist)).not.toThrow()
    expect(() => parseInstalledDefinition('darwin', '', false, { ...basePlist, ExitTimeOut: 30 })).not.toThrow()
    expect(() => parseInstalledDefinition('darwin', '', false, { ...basePlist, ExitTimeOut: 60 })).toThrow(/Custom LaunchAgent/)
  })

  it('accepts legacy and updated Linux systemd TimeoutStopSec=35 while rejecting custom values', () => {
    const makeUnit = (extraLine = '') => [
      '[Unit]',
      'Description=Keiko Gateway',
      'After=default.target',
      '[Service]',
      'Type=simple',
      'Environment=KEIKO_HOME=/tmp/keiko-data KEIKO_ENV=production HOST=127.0.0.1 PORT=16369 KEIKO_GATEWAY_TOKEN_FILE=/tmp/keiko-data/config/gateway-token',
      `ExecStart=/usr/local/bin/keiko ${baseLaunchArgs.join(' ')}`,
      'Restart=on-failure',
      'RestartSec=3',
      ...(extraLine ? [extraLine] : []),
      '[Install]',
      'WantedBy=default.target',
    ].join('\n')

    expect(() => parseInstalledDefinition('linux', makeUnit(), false)).not.toThrow()
    expect(() => parseInstalledDefinition('linux', makeUnit('TimeoutStopSec=35'), false)).not.toThrow()
    expect(() => parseInstalledDefinition('linux', makeUnit('TimeoutStopSec=90'), false)).toThrow(/Custom systemd/)
  })

  it('omits TimeoutStopSec and ExitTimeOut when rendering service definitions so <=0.3.3 coordinators can parse them', async () => {
    const root = createTempDir()
    const dataRoot = path.join(root, 'data')
    const homeDir = path.join(root, 'home')
    const tokenFile = path.join(dataRoot, 'config', 'gateway-token')
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true })
    fs.writeFileSync(tokenFile, 'test-token', { mode: 0o600 })

    const linuxManager = new GatewayServiceManager({
      platform: 'linux',
      linuxServiceScope: 'user',
      dataRoot,
      homeDir,
      host: '127.0.0.1',
      port: 16369,
      environment: 'production',
      gatewayTokenFile: tokenFile,
      nodeExecutable: path.join(root, 'node'),
      entrypoint: path.join(root, 'cli.js'),
      commandRunner: async (_command, args) => ({
        exitCode: args.includes('is-active') ? 3 : 0,
        stdout: '',
        stderr: '',
      }),
    })
    await linuxManager.install({ start: false })
    const unitContent = fs.readFileSync(linuxManager.definitionPath, 'utf8')
    expect(unitContent).not.toContain('TimeoutStopSec=')
    const legacySystemdDirectives = new Set([
      'Description', 'After', 'Type', 'User', 'WorkingDirectory',
      'Environment', 'ExecStart', 'Restart', 'RestartSec', 'WantedBy',
    ])
    for (const rawLine of unitContent.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || /^\[(Unit|Service|Install)\]$/.test(line)) continue
      const directive = line.slice(0, line.indexOf('='))
      expect(legacySystemdDirectives.has(directive)).toBe(true)
    }

    const macManager = new GatewayServiceManager({
      platform: 'darwin',
      dataRoot,
      homeDir,
      host: '127.0.0.1',
      port: 16369,
      environment: 'production',
      gatewayTokenFile: tokenFile,
      nodeExecutable: path.join(root, 'node'),
      entrypoint: path.join(root, 'cli.js'),
      commandRunner: async () => ({ exitCode: 1, stdout: '', stderr: 'Could not find service' }),
    })
    await macManager.install({ start: false })
    const plistContent = fs.readFileSync(macManager.definitionPath, 'utf8')
    expect(plistContent).not.toContain('<key>ExitTimeOut</key>')
    const topLevelPlist = plistContent.replace(/<key>EnvironmentVariables<\/key><dict>[\s\S]*?<\/dict>/, '')
    const legacyLaunchAgentKeys = new Set([
      'KeikoManaged', 'Label', 'AssociatedBundleIdentifiers',
      'ProgramArguments', 'RunAtLoad', 'KeepAlive',
    ])
    for (const match of topLevelPlist.matchAll(/<key>([^<]+)<\/key>/g)) {
      expect(legacyLaunchAgentKeys.has(match[1]!)).toBe(true)
    }
  })
})

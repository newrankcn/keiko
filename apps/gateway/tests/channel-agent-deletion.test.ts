import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { ChannelManager } from '../src/channels/channel-manager.js'
import { AgentDeletionService } from '../src/infrastructure/agent-deletion-service.js'
import { SqliteJobStore } from '../src/infrastructure/database/sqlite-job-store.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { JobRunner } from '../src/infrastructure/job-runner.js'

it('对已改绑账号恢复删除门禁，失败后仍禁止认领或发送', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-channel-deletion-'))
  const agentDb = new Database(':memory:')
  const globalDb = new Database(':memory:')
  try {
    migrateStorage(agentDb, 'agent')
    migrateStorage(globalDb, 'global')
    agentDb.prepare(`INSERT INTO channel_inbox_messages (id,seq,channel_type,account_id,message_id,message_kind,
      peer_kind,peer_id,sender_id,result_code,received_at)
      VALUES ('receipt-a',1,'wecom','moved-account','ext-a','run_stop','direct','user-a','user-a','CHANNEL_NO_ACTIVE_RUN',?)`)
      .run('2026-12-19T00:00:00.000Z')
    const agentsPath = path.join(dataRoot, 'agents')
    fs.mkdirSync(path.join(agentsPath, 'agent-a'), { recursive: true })
    const stores = { isOpen: () => true, isBlocked: () => false, getDatabase: () => agentDb,
      listDatabases: () => [{ agentId: 'agent-a' }], block: vi.fn(), unblock: vi.fn() }
    const jobs = new SqliteJobStore(globalDb)
    const runner = new JobRunner(jobs)
    const manager = new ChannelManager({} as never, {} as never, {} as never, { installAccountAdmission: vi.fn() } as never,
      { bindings: [{ match: { channel: 'wecom', accountId: 'moved-account' }, agentId: 'agent-b' }] })
    const configure = () => new AgentDeletionService(
      { dataRoot, agentsPath, dbPath: path.join(dataRoot, 'global.sqlite'), settingsFilePath: path.join(dataRoot, 'keiko.json') } as never,
      { loadSettings: () => ({ agents: [{ id: 'agent-a' }] }), revision: () => 'revision' } as never,
      new Map([['agent-a', { id: 'agent-a' }]]) as never, stores as never,
      { assertAgentIdleWithinAdmission: async () => undefined } as never,
      { listProjects: async () => [] } as never, new StorageCoordinator(), runner,
      { getWecomConfiguration: () => ({ editable: true }) } as never, manager, {} as never,
      { defaultAgentId: 'main', hostManaged: false, isBusy: () => false, isAccountBusy: () => false, resourceRoots: () => [], forget: () => undefined },
    )
    const deletion = configure()
    manager.installDeletionAdmission((channel, accountId) => channel === 'wecom' && deletion.isChannelAccountBlocked(accountId))
    runner.register('agent.delete', {
      execute: async () => {
        expect(manager.isAccountAdmissionOpen('wecom', 'moved-account')).toBe(false)
        throw new Error('用例模拟清理未完成')
      },
      failure: (error) => deletion.failure(error), settled: (job) => deletion.settled(job), project: (job) => deletion.project(job),
    })

    const preview = await deletion.preview('agent-a')
    expect(preview).toMatchObject({ canDelete: true, accounts: ['moved-account'] })
    expect(manager.isAccountAdmissionOpen('wecom', 'moved-account')).toBe(true)
    await expect(deletion.delete('agent-a', { impactRevision: preview.impactRevision, idempotencyKey: 'delete-a' }))
      .rejects.toMatchObject({ code: 'AGENT_DELETION_FAILED' })
    const [job] = jobs.byType('agent.delete')
    expect(job).toMatchObject({ status: 'failed', args: { accounts: ['moved-account'] } })
    expect(stores.block).toHaveBeenCalledWith('agent-a')
    const send = vi.fn(async () => undefined)
    expect(await manager.executeDeliveryTask('wecom', 'moved-account', send)).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(manager.isAccountAdmissionOpen('wecom', 'unrelated-account')).toBe(true)

    const restarted = configure()
    expect(restarted.isChannelAccountBlocked('moved-account')).toBe(true)
    expect(jobs.transition(job!.id, 'failed', 'succeeded', null)).toBe(true)
    restarted.settled(jobs.get(job!.id)!)
    expect(restarted.isChannelAccountBlocked('moved-account')).toBe(false)
  } finally {
    agentDb.close()
    globalDb.close()
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

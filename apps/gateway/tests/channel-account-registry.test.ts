import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SyncChannelAccountRegistryInput } from '@keiko/protocol'
import { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import { StorageInstanceLock } from '../src/infrastructure/instance-lock.js'
import { initializeStorageDirectories, resolveStoragePaths } from '../src/infrastructure/storage-path.js'

const tempDirs: string[] = []
const cleanups: (() => void)[] = []

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-channel-account-test-')))
  tempDirs.push(root)
  const dataRoot = path.join(root, 'data')
  const paths = resolveStoragePaths({ dataRoot, dbPath: path.join(dataRoot, 'data', 'keiko.sqlite'), env: 'production' })
  initializeStorageDirectories(paths)
  const lock = new StorageInstanceLock(paths)
  lock.acquire()
  const global = new SqliteGlobalStore(paths, lock)
  cleanups.push(() => {
    global.close()
    lock.release()
  })
  return global
}

function sync(global: SqliteGlobalStore, configured: SyncChannelAccountRegistryInput['configured'],
  historical: SyncChannelAccountRegistryInput['historical'] = []): void {
  global.syncChannelAccountRegistry({ configured, historical, updatedAt: '2026-12-19T00:00:00.000Z' })
}

function captureFailure(operation: () => void): unknown {
  try { operation() } catch (error) { return error }
  return undefined
}

describe('渠道账号注册表', () => {
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  })

  it('持久化当前账号状态，并在配置移除后保留退役身份', async () => {
    const global = fixture()
    sync(global, [{ channelType: 'wecom', accountId: 'bot-a', status: 'active' }])
    expect(await global.listChannelAccounts()).toEqual([{
      channelType: 'wecom', accountId: 'bot-a', status: 'active',
      createdAt: '2026-12-19T00:00:00.000Z', retiredAt: null,
    }])

    sync(global, [], [{ channelType: 'wecom', accountId: 'bot-a' }])
    expect((await global.listChannelAccounts())[0]).toMatchObject({ status: 'retired', retiredAt: '2026-12-19T00:00:00.000Z' })
    expect(captureFailure(() => global.assertChannelAccountAvailable('wecom', 'bot-a')))
      .toMatchObject({ code: 'CHANNEL_ACCOUNT_ID_RETIRED' })
  })

  it('允许在同一 ID 下停用或恢复活动账号，但拒绝复用退役 ID', async () => {
    const global = fixture()
    sync(global, [{ channelType: 'wecom', accountId: 'bot-b', status: 'active' }])
    sync(global, [{ channelType: 'wecom', accountId: 'bot-b', status: 'disabled' }])
    const disabled = (await global.listChannelAccounts())[0]
    expect(disabled?.status).toBe('disabled')

    sync(global, [], [{ channelType: 'wecom', accountId: 'bot-b' }])
    expect(captureFailure(() => sync(global, [{ channelType: 'wecom', accountId: 'bot-b', status: 'active' }])))
      .toMatchObject({ code: 'CHANNEL_ACCOUNT_ID_RETIRED' })
    expect((await global.listChannelAccounts())[0]?.status).toBe('retired')
  })
})

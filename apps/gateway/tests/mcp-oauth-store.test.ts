import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { McpFileOAuthStore } from '../src/infrastructure/mcp-oauth-store.js'

const tempDirs: string[] = []

function createPrivateDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-mcp-oauth-store-test-')))
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('McpFileOAuthStore', () => {
  it('saves, loads, extracts secrets, and removes per-server OAuth state atomically with private permissions', async () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp-oauth.json')
    const store = new McpFileOAuthStore(file)

    expect(await store.load('linear')).toBeUndefined()
    await store.save('linear', {
      serverUrl: 'https://mcp.linear.app/mcp',
      tokens: {
        access_token: 'access-secret-1',
        token_type: 'Bearer',
        refresh_token: 'refresh-secret-1',
        id_token: 'id-secret-1',
        scope: 'read write',
      },
      tokensExpireAt: Date.now() + 3_600_000,
      clientInformation: {
        client_id: 'dcr-1',
        client_secret: 'dcr-client-secret-1',
      },
    })

    if (process.platform !== 'win32') {
      expect(fs.lstatSync(file).mode & 0o777).toBe(0o600)
    }

    const loaded = await store.load('linear')
    expect(loaded?.tokens?.access_token).toBe('access-secret-1')
    expect(await store.getSecretValues('linear')).toEqual(
      expect.arrayContaining(['access-secret-1', 'refresh-secret-1', 'id-secret-1', 'dcr-client-secret-1']),
    )

    // 并发写入不同 Server 不互相覆盖
    await Promise.all([
      store.save('s1', { serverUrl: 'https://s1.example.com/mcp' }),
      store.save('s2', { serverUrl: 'https://s2.example.com/mcp' }),
      store.save('s3', { serverUrl: 'https://s3.example.com/mcp' }),
    ])
    expect((await store.load('s1'))?.serverUrl).toBe('https://s1.example.com/mcp')
    expect((await store.load('s2'))?.serverUrl).toBe('https://s2.example.com/mcp')
    expect((await store.load('s3'))?.serverUrl).toBe('https://s3.example.com/mcp')

    await store.remove('linear')
    expect(await store.load('linear')).toBeUndefined()
  })

  it('serializes concurrent operations per server with withRefreshLock', async () => {
    const dir = createPrivateDir()
    const store = new McpFileOAuthStore(path.join(dir, 'mcp-oauth.json'))
    const timeline: string[] = []

    await Promise.all([
      store.withRefreshLock('srv', async () => {
        timeline.push('enter-1')
        await new Promise((resolve) => setTimeout(resolve, 40))
        timeline.push('exit-1')
      }),
      store.withRefreshLock('srv', async () => {
        timeline.push('enter-2')
        timeline.push('exit-2')
      }),
    ])

    expect(timeline).toEqual(['enter-1', 'exit-1', 'enter-2', 'exit-2'])
  })

  it('rejects world/group readable file permissions and corrupted JSON with MCP_CREDENTIALS_UNAVAILABLE', async () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp-oauth.json')
    fs.writeFileSync(file, '{invalid json', { encoding: 'utf8', mode: 0o600 })
    const store = new McpFileOAuthStore(file)
    await expect(store.load('any')).rejects.toMatchObject({
      code: GATEWAY_ERROR_CODES.MCP_CREDENTIALS_UNAVAILABLE,
    })

    if (process.platform !== 'win32') {
      fs.writeFileSync(file, JSON.stringify({ version: 1, servers: {} }), { encoding: 'utf8', mode: 0o600 })
      fs.chmodSync(file, 0o644)
      await expect(store.load('any')).rejects.toMatchObject({
        code: GATEWAY_ERROR_CODES.MCP_CREDENTIALS_UNAVAILABLE,
      })
    }
  })
})

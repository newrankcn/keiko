import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { McpJsonConfigStore } from '../src/infrastructure/mcp-config-store.js'

const tempDirs: string[] = []

function createPrivateDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-mcp-config-test-')))
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('McpJsonConfigStore protocol option', () => {
  it('persists protocol 2026-07-28 and omits default auto when serializing mcp.json', () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp.json')
    const store = new McpJsonConfigStore(file)

    store.writeServer('stateless-http', {
      name: 'Stateless HTTP',
      enabled: true,
      transport: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headerKeys: [],
        protocol: '2026-07-28',
      },
    })
    store.writeServer('auto-stdio', {
      name: 'Auto Stdio',
      enabled: true,
      transport: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'demo'],
        environmentKeys: [],
        protocol: 'auto',
      },
    })

    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(raw.mcpServers['stateless-http']?.protocol).toBe('2026-07-28')
    expect(raw.mcpServers['auto-stdio']?.protocol).toBeUndefined()

    const reloaded = new McpJsonConfigStore(file).read()
    expect(reloaded.mcpServers['stateless-http']?.transport.protocol).toBe('2026-07-28')
    expect(reloaded.mcpServers['auto-stdio']?.transport.protocol).toBeUndefined()
  })

  it('rejects invalid protocol values when reading mcp.json', () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp.json')
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      mcpServers: {
        bad: {
          url: 'https://mcp.example.com/mcp',
          protocol: '2025-11-25',
        },
      },
    }), { encoding: 'utf8', mode: 0o600 })

    const store = new McpJsonConfigStore(file)
    let errorCode: string | undefined
    try {
      store.read()
    } catch (error) {
      errorCode = (error as { code?: string }).code
    }
    expect(errorCode).toBe(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID)
  })
})

describe('McpJsonConfigStore OAuth configuration', () => {
  it('persists zero-config, pre-registered, and manual-endpoint OAuth configs and separates clientSecret', () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp.json')
    const store = new McpJsonConfigStore(file)

    store.writeServer('dcr-http', {
      name: 'DCR HTTP',
      enabled: true,
      transport: {
        type: 'streamable-http',
        url: 'https://mcp.linear.app/mcp',
        headerKeys: [],
        oauth: {},
      },
    })
    store.writeServer('manual-http', {
      name: 'Manual OAuth',
      enabled: false,
      transport: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headerKeys: ['X-Workspace'],
        oauth: {
          clientId: 'client-123',
          scope: 'read   write',
          callbackPort: 8765,
          callbackUrl: 'http://127.0.0.1:8765/callback',
          authorizationEndpoint: 'https://auth.example.com/authorize',
          tokenEndpoint: 'https://auth.example.com/token',
          issuer: 'https://auth.example.com',
        },
      },
      credentials: { 'X-Workspace': 'ws-1' },
      oauthClientSecret: 'secret-xyz',
    })

    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      mcpServers: Record<string, { oauth?: Record<string, unknown> }>
    }
    expect(raw.mcpServers['dcr-http']?.oauth).toEqual({})
    expect(raw.mcpServers['manual-http']?.oauth).toMatchObject({
      clientId: 'client-123',
      clientSecret: 'secret-xyz',
      scope: 'read write',
      callbackPort: 8765,
      callbackUrl: 'http://127.0.0.1:8765/callback',
      authorizationEndpoint: 'https://auth.example.com/authorize',
      tokenEndpoint: 'https://auth.example.com/token',
      issuer: 'https://auth.example.com',
    })

    const reloaded = new McpJsonConfigStore(file)
    const manual = reloaded.getServer('manual-http')
    expect(manual?.oauthClientSecret).toBe('secret-xyz')
    expect(manual?.transport.type).toBe('streamable-http')
    if (manual?.transport.type === 'streamable-http') {
      expect(manual.transport.oauth).toEqual({
        clientId: 'client-123',
        scope: 'read write',
        callbackPort: 8765,
        callbackUrl: 'http://127.0.0.1:8765/callback',
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
        issuer: 'https://auth.example.com',
      })
    }

    // 显式清空 oauthClientSecret 时不得回落保留旧值
    reloaded.writeServer('manual-http', {
      name: manual!.name,
      enabled: manual!.enabled,
      transport: manual!.transport,
      credentials: manual!.credentials,
      oauthClientSecret: undefined,
    })
    expect(new McpJsonConfigStore(file).getServer('manual-http')?.oauthClientSecret).toBeUndefined()
  })

  it('rejects invalid OAuth combinations in mcp.json', () => {
    const cases: Array<Record<string, unknown>> = [
      // 静态 Authorization Header 与 oauth 冲突
      {
        url: 'https://mcp.example.com/mcp',
        headers: { authorization: 'Bearer static' },
        oauth: {},
      },
      // clientSecret 缺少 clientId
      {
        url: 'https://mcp.example.com/mcp',
        oauth: { clientSecret: 'only-secret' },
      },
      // 非回环 callbackUrl
      {
        url: 'https://mcp.example.com/mcp',
        oauth: { callbackUrl: 'https://evil.example.com/callback' },
      },
      // callbackUrl 与 callbackPort 端口不一致
      {
        url: 'https://mcp.example.com/mcp',
        oauth: { callbackUrl: 'http://127.0.0.1:9000/callback', callbackPort: 9001 },
      },
      // 手动端点未成对提供
      {
        url: 'https://mcp.example.com/mcp',
        oauth: { clientId: 'c1', authorizationEndpoint: 'https://auth.example.com/authorize' },
      },
      // 手动端点缺少 clientId
      {
        url: 'https://mcp.example.com/mcp',
        oauth: {
          authorizationEndpoint: 'https://auth.example.com/authorize',
          tokenEndpoint: 'https://auth.example.com/token',
        },
      },
      // 手动端点与 authServerMetadataUrl 互斥
      {
        url: 'https://mcp.example.com/mcp',
        oauth: {
          clientId: 'c1',
          authServerMetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
          authorizationEndpoint: 'https://auth.example.com/authorize',
          tokenEndpoint: 'https://auth.example.com/token',
        },
      },
      // issuer 仅限手动端点模式
      {
        url: 'https://mcp.example.com/mcp',
        oauth: { issuer: 'https://auth.example.com' },
      },
      // 拒绝未支持的未知字段（如 clientRegistration）
      {
        url: 'https://mcp.example.com/mcp',
        oauth: { clientRegistration: 'cimd' },
      },
      // stdio 不允许配置 oauth
      {
        command: 'npx',
        args: ['-y', 'demo'],
        oauth: {},
      },
    ]

    for (const entry of cases) {
      const dir = createPrivateDir()
      const file = path.join(dir, 'mcp.json')
      fs.writeFileSync(file, JSON.stringify({ version: 1, mcpServers: { bad: entry } }), { encoding: 'utf8', mode: 0o600 })
      const store = new McpJsonConfigStore(file)
      expect(() => store.read()).toThrowError(expect.objectContaining({ code: GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID }))
    }
  })
})

describe('McpJsonConfigStore explicit disk reload', () => {
  const stdio = (command: string, args: string[]) => ({
    type: 'stdio' as const,
    command,
    args,
    environmentKeys: [],
  })

  it('reads disk changes without touching the cached snapshot until committed', async () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp.json')
    const store = new McpJsonConfigStore(file)
    store.writeServer('keep', { name: 'Keep', enabled: true, transport: stdio('npx', ['keep']) })

    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      mcpServers: {
        keep: { command: 'npx', args: ['keep-v2'] },
        added: { url: 'https://mcp.example.com/mcp', headers: { 'X-Api-Key': 'value-1' } },
      },
    }), { encoding: 'utf8', mode: 0o600 })

    const fromDisk = store.readFromDisk()
    expect(Object.keys(fromDisk.mcpServers)).toEqual(['keep', 'added'])
    expect(fromDisk.mcpServers.added?.credentials).toEqual({ 'X-Api-Key': 'value-1' })
    // 未提交前已加载快照与凭据边界保持原值
    expect(store.listServers().keep?.transport).toEqual(stdio('npx', ['keep']))
    expect(store.getServer('added')).toBeNull()

    store.commitLoadedDocument(fromDisk)
    expect(store.listServers().keep?.transport).toEqual(stdio('npx', ['keep-v2']))
    expect(store.getServer('added')?.transport.type).toBe('streamable-http')
    expect(await store.get('added')).toEqual({ 'X-Api-Key': 'value-1' })
  })

  it('returns an empty document when disk file is missing without clearing the cached snapshot', () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp.json')
    const store = new McpJsonConfigStore(file)
    store.writeServer('keep', { name: 'Keep', enabled: true, transport: stdio('npx', ['keep']) })

    fs.rmSync(file)
    const fromDisk = store.readFromDisk()
    expect(Object.keys(fromDisk.mcpServers)).toEqual([])
    expect(store.getServer('keep')).not.toBeNull()

    store.commitLoadedDocument(fromDisk)
    expect(store.listServers()).toEqual({})
  })

  it('rejects corrupted, invalid, or non-private disk files without touching the cached snapshot', () => {
    const dir = createPrivateDir()
    const file = path.join(dir, 'mcp.json')
    const store = new McpJsonConfigStore(file)
    store.writeServer('keep', { name: 'Keep', enabled: true, transport: stdio('npx', ['keep']) })

    const invalidContents = [
      '{ broken',
      JSON.stringify({ version: 2, mcpServers: {} }),
      JSON.stringify({ version: 1, mcpServers: {}, extra: true }),
      JSON.stringify({ version: 1, mcpServers: { bad: { url: 'http://remote.example.com/mcp' } } }),
    ]
    for (const content of invalidContents) {
      fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 })
      expect(() => store.readFromDisk()).toThrowError(expect.objectContaining({ code: GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID }))
      expect(store.getServer('keep')?.name).toBe('Keep')
    }

    if (process.platform !== 'win32') {
      fs.writeFileSync(file, JSON.stringify({ version: 1, mcpServers: {} }), { encoding: 'utf8', mode: 0o600 })
      fs.chmodSync(file, 0o644)
      expect(() => store.readFromDisk()).toThrowError(expect.objectContaining({ code: GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID }))
      fs.chmodSync(file, 0o600)
      expect(store.getServer('keep')?.name).toBe('Keep')
    }
  })
})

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

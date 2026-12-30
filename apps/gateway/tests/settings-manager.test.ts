import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_AGENT_LIMITS, STORAGE_ERROR_CODES, type AgentConfig } from '@keiko/protocol'
import { AgentConfigurationService } from '../src/infrastructure/agent-configuration-service.js'
import type { AgentProfileStore } from '../src/infrastructure/agent-profile-store.js'
import {
  assertNoCredentials,
  computeAgentRevision,
  selectAgentDefinitions,
  selectAgentFields,
  SettingsManager,
  validateSettingsSchema,
} from '../src/infrastructure/settings-manager.js'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-settings-manager-test-')))
  tempDirs.push(dir)
  return dir
}

function captureCode(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SettingsManager 启动读取与主动保存', () => {
  it('保留已停用的沙盒 MCP 交付阈值，不改写旧配置', () => {
    const file = path.join(createTempDir(), 'keiko.json')
    const original = '{"version":1,"sandbox":{"mcpFileDeliveryThresholdBytes":32768}}'
    fs.writeFileSync(file, original)
    expect(new SettingsManager(file).loadSettings()).toMatchObject({ sandbox: { mcpFileDeliveryThresholdBytes: 32768 } })
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it.each([
    { legacy: {} }, { legacy: { 'ext/sample/inspect': 'allow', 'ext/sample/change': 'deny', 'ext/sample/confirm': 'ask' } },
    { legacy: '不是策略对象' }, { legacy: [true, null] }, { legacy: null },
  ])('忽略旧字段和正常附加项，不改写文件，也不进入嵌入式 Agent 默认值', ({ legacy }) => {
    const file = path.join(createTempDir(), 'keiko.json')
    const agent = Object.freeze({ id: 'MAIN', accessMode: 'auto' as const, extensionTools: legacy, panel: 'compact' })
    const defaults = Object.freeze({ name: 'Assistant', extensionTools: legacy })
    const original = JSON.stringify({ version: 1, companion: { columns: 2 }, agents: [agent] }, null, 2)
    fs.writeFileSync(file, original)
    const manager = new SettingsManager(file)
    const expected = { id: 'MAIN', accessMode: 'auto' }
    expect(manager.loadSettings({ createIfMissing: false })).toEqual({ version: 1, agents: [expected] })
    expect(manager.loadSettings()).toEqual({ version: 1, agents: [expected] })
    expect(selectAgentDefinitions([agent])).toEqual([expected])
    expect(selectAgentFields(defaults)).toEqual({ name: 'Assistant' })
    expect(agent.extensionTools).toBe(legacy)
    expect(defaults.extensionTools).toBe(legacy)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('原子保存时按规范化 ID 保留附加数据，移除条目不复活，新增条目不继承', () => {
    const file = path.join(createTempDir(), 'keiko.json')
    const manager = new SettingsManager(file)
    const mainExtras = { extensionTools: { 'ext/sample/inspect': 'deny' }, panel: 'compact' }
    const original = { version: 1, companion: { layout: 'list' }, agents: [
      { id: 'MAIN', ...mainExtras }, { id: 'Work', panel: { order: 3 } }, { id: 'retired', panel: 'hidden' },
    ] }
    fs.writeFileSync(file, JSON.stringify(original))
    const initialRevision = manager.revision()
    const main = { id: 'main', modelId: '' }
    const withExtras = { ...main, ...mainExtras }
    expect(computeAgentRevision(withExtras)).toBe(computeAgentRevision(main))

    const changed = { ...original, companion: { layout: 'grid' } }
    fs.writeFileSync(file, JSON.stringify(changed))
    const id = '@example/sample'
    const setting = { version: '1.0.0', host: { enabled: true } }
    expect(captureCode(() => manager.replaceExtension(id, setting, initialRevision))).toBe('CONFIG_REVISION_CONFLICT')
    const revision = manager.replaceExtension(id, setting, manager.revision())
    expect(revision).toBe(manager.revision())
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...changed, extensions: { [id]: setting } })

    const agents = [{ id: 'work' }, { id: 'new' }, { id: 'main', name: 'Renamed' }]
    expect(manager.saveSettings({ agents, timeZone: 'UTC' })).toEqual({ version: 1, agents, timeZone: 'UTC', extensions: { [id]: setting } })
    const persisted = { version: 1, companion: changed.companion, timeZone: 'UTC', extensions: { [id]: setting }, agents: [
      { id: 'work', panel: { order: 3 } }, { id: 'new' }, { id: 'main', name: 'Renamed', ...mainExtras },
    ] }
    const saved = fs.readFileSync(file, 'utf8')
    expect(JSON.parse(saved)).toEqual(persisted)
    expect(manager.prepareSettingsFile({ ...manager.loadSettings(), timeZone: 'system' })).toEqual({ ...persisted, timeZone: 'system' })
    expect(fs.readFileSync(file, 'utf8')).toBe(saved)
  })

  it('深层附加数据不受服务有效 JSON 修订预算限制，且修改仍使修订过期', () => {
    const file = path.join(createTempDir(), 'keiko.json')
    const manager = new SettingsManager(file)
    const companion = (value: string) => '['.repeat(70) + JSON.stringify(value) + ']'.repeat(70)
    fs.writeFileSync(file, `{"version":1,"companion":${companion('before')}}`)
    expect(manager.loadSettings()).toEqual({ version: 1 })
    const revision = manager.revision()
    fs.writeFileSync(file, `{"version":1,"companion":${companion('after')}}`)
    expect(captureCode(() => manager.replaceExtension('@example/sample', undefined, revision))).toBe('CONFIG_REVISION_CONFLICT')
  })

  it.each([
    '[]', '{', '{"version":2,"companion":{}}', '{"version":1,"agents":null}',
    '{"version":1,"agents":[{"id":"main","accessMode":"other","extensionTools":{}}]}',
    '{"version":1,"agents":[{"id":"main"},{"id":"MAIN"}]}',
    '{"version":1,"agents":[{"id":"main","limits":{"unsupported":1}}]}',
    '{"version":1,"gateway":{"auth":{"allowGatewayTokenWebLogin":23}}}',
    '{"version":1,"companion":{"apiKey":"example-only"}}',
  ])('仍拒绝非法根结构、服务设置或凭据：%s', (source) => {
    const file = path.join(createTempDir(), 'keiko.json')
    const manager = new SettingsManager(file)
    fs.writeFileSync(file, source)
    expect(captureCode(() => manager.loadSettings())).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(fs.readFileSync(file, 'utf8')).toBe(source)
  })

  it('Agent 管理读写和设置保存不采纳旧工具策略', () => {
    const file = path.join(createTempDir(), 'keiko.json')
    const extensionTools = { 'ext/sample/inspect': 'deny' }
    const source = JSON.stringify({ version: 1, agents: [{ id: 'main', extensionTools }] })
    fs.writeFileSync(file, source)
    const settings = new SettingsManager(file)
    const main: AgentConfig = { id: 'main', modelId: '', limits: DEFAULT_AGENT_LIMITS }
    const unsupported = async (): Promise<never> => { throw new Error('not used') }
    const service = new AgentConfigurationService(settings, new Map([['main', main]]), undefined, new Set(), {
      defaults: main, defaultAgentId: 'main', hostManaged: false,
      prepare: () => { throw new Error('invalid input must be rejected before prepare') },
      assertAvailable: () => undefined, assertDirectoryAvailable: () => undefined,
      remove: unsupported, preview: unsupported,
    }, {} as AgentProfileStore)
    const patch = { name: 'New name', extensionTools }
    const current = service.get('main')
    expect(current).not.toHaveProperty('extensionTools')
    expect(captureCode(() => service.create({ id: 'new', ...patch }))).toBe('INVALID_ARGUMENTS')
    expect(captureCode(() => service.update('main', patch, current.revision))).toBe('INVALID_ARGUMENTS')
    expect(captureCode(() => settings.saveSettings({ agents: [{ id: 'main', ...patch }] }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(fs.readFileSync(file, 'utf8')).toBe(source)
  })
})

describe('SettingsManager browser settings', () => {
  it('accepts omitted settings, automatic discovery and syntactically valid explicit overrides', () => {
    for (const browser of [undefined, {}, { enabled: false }, { videoBackend: 'selkies' }, {
      selkies: {},
    }, {
      videoBackend: 'selkies', selkies: { executablePath: '/opt/selkies' },
    }, {
      enabled: true, product: 'edge', downloadSource: 'china',
    }, {
      enabled: true, product: 'chrome', downloadSource: 'global',
      downloadBaseUrl: 'https://mirror.example.com/chrome-for-testing',
      executablePath: path.join(path.parse(process.cwd()).root, 'Not installed', 'Chrome'),
    }]) expect(() => validateSettingsSchema({ version: 1, browser })).not.toThrow()
  })

  it('只读兼容旧文件中的码率，保留可执行路径且不允许重新写入码率', () => {
    const file = path.join(createTempDir(), 'keiko.json')
    const manager = new SettingsManager(file)
    const selkies = { executablePath: '/opt/selkies', maxBitrateKbps: 3000 }
    const original = JSON.stringify({ version: 1, browser: { selkies } })
    fs.writeFileSync(file, original)
    expect(manager.loadSettings().browser?.selkies).toEqual({ executablePath: '/opt/selkies' })
    expect(() => manager.saveSettings({ browser: { selkies } })).toThrow('browser.selkies')
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    fs.writeFileSync(file, JSON.stringify({ version: 1, browser: { selkies: { maxBitrateKbps: '3000' } } }))
    expect(captureCode(() => manager.loadSettings())).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })

  it.each([null, [], false, { enabled: 'false' }, { executablePath: './chrome' },
    { executablePath: path.resolve('Chrome') + '\0' }, { product: 'safari' }, { mode: 'attach' }, { mode: 'managed' },
    { videoBackend: 'ffmpeg' }, { videoBackend: 'test' },
    { selkies: { publicIp: '203.0.113.10' } }, { selkies: { publicPort: 443 } },
    { selkies: { maxBitrateKbps: 499 } }, { selkies: { maxBitrateKbps: 20_001 } },
    { selkies: { maxBitrateKbps: 1500.5 } }, { selkies: { maxBitrateKbps: 2000 } },
    { selkies: { executablePath: 'selkies' } },
    { selkies: { udpMuxPort: 30000 } },
    { idleShutdownMinutes: 0 }, { idleShutdownMinutes: 30 },
    { idleShutdownMinutes: -1 }, { idleShutdownMinutes: 0.5 },
    { idleShutdownMinutes: Number.MAX_SAFE_INTEGER + 1 }, { headless: true },
    { downloadSource: 'eu' }, { downloadBaseUrl: 'http://mirror.example.com/chrome' },
    { downloadBaseUrl: 'https://user:pass@mirror.example.com/chrome' },
    { downloadBaseUrl: 'https://mirror.example.com/chrome?token=1' },
    { downloadBaseUrl: 'https://mirror.example.com/../chrome' },
  ])('rejects invalid settings: %j', (browser) => {
    expect(captureCode(() => validateSettingsSchema({ version: 1, browser }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })
})

describe('SettingsManager gateway.auth credential validation', () => {
  it('allows valid gateway.auth settings in schema validation and disk persistence', () => {
    const settings = {
      version: 1 as const,
      gateway: {
        auth: {
          allowGatewayTokenWebLogin: false,
          sessionTtlHours: 24,
        },
      },
    }

    expect(() => assertNoCredentials(settings)).not.toThrow()
    expect(() => validateSettingsSchema(settings)).not.toThrow()

    const dir = createTempDir()
    const file = path.join(dir, 'keiko.json')
    fs.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8')

    const manager = new SettingsManager(file)
    expect(manager.loadSettings()).toEqual(settings)

    const updated = manager.saveSettings({
      gateway: {
        auth: {
          allowGatewayTokenWebLogin: true,
          sessionTtlHours: 168,
        },
      },
    })
    expect(updated.gateway?.auth).toEqual({
      allowGatewayTokenWebLogin: true,
      sessionTtlHours: 168,
    })
  })

  it('still rejects credential keys inside gateway.auth or non-boolean/non-object values', () => {
    expect(captureCode(() => validateSettingsSchema({
      version: 1,
      gateway: { auth: { secret: 'top-secret' } },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)

    expect(captureCode(() => validateSettingsSchema({
      version: 1,
      gateway: { auth: { gatewayToken: 'tok-123' } },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)

    expect(captureCode(() => assertNoCredentials({
      version: 1,
      gateway: { auth: 'raw-token' },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)

    expect(captureCode(() => assertNoCredentials({
      version: 1,
      gateway: { auth: { allowGatewayTokenWebLogin: 'raw-token' } },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)

    expect(captureCode(() => assertNoCredentials({
      version: 1,
      gateway: { auth: { allowGatewayTokenWebLogin: { secret: 'x' } } },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })

  it('still rejects auth and allowGatewayTokenWebLogin outside gateway.auth', () => {
    expect(captureCode(() => assertNoCredentials({
      version: 1,
      auth: { allowGatewayTokenWebLogin: false },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)

    expect(captureCode(() => assertNoCredentials({
      version: 1,
      logging: { auth: 'token' },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)

    expect(captureCode(() => assertNoCredentials({
      version: 1,
      extensions: {
        '@acme/demo': {
          enabled: true,
          config: { auth: 'secret' },
        },
      },
    }))).toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })
})

describe('SettingsManager model reasoningSummary validation', () => {
  function settingsWith(api: string, reasoningSummary: unknown) {
    return {
      version: 1 as const,
      modelProviders: [{
        id: 'openai',
        name: 'OpenAI',
        api,
        baseUrl: 'https://api.openai.com/v1',
        enabled: true,
        models: [{
          id: 'gpt-5.2',
          name: 'GPT 5.2',
          enabled: true,
          capabilities: ['tools'],
          maxOutputTokens: 128000,
          reasoningSummary,
        }],
      }],
    }
  }

  it('accepts off and auto for openai-responses models', () => {
    expect(() => validateSettingsSchema(settingsWith('openai-responses', 'off'))).not.toThrow()
    expect(() => validateSettingsSchema(settingsWith('openai-responses', 'auto'))).not.toThrow()
  })

  it('rejects unknown reasoning summary values', () => {
    expect(captureCode(() => validateSettingsSchema(settingsWith('openai-responses', 'detailed'))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(captureCode(() => validateSettingsSchema(settingsWith('openai-responses', null))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })

  it('rejects reasoning summary on protocols other than openai-responses', () => {
    for (const api of ['openai-chat-completions', 'anthropic-messages', 'google-generative-ai']) {
      expect(captureCode(() => validateSettingsSchema(settingsWith(api, 'off'))))
        .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    }
  })
})

describe('SettingsManager model compat fields validation', () => {
  function settingsWithModel(api: string, extra: Record<string, unknown>) {
    return {
      version: 1 as const,
      modelProviders: [{
        id: 'provider-1',
        name: 'Provider 1',
        api,
        baseUrl: 'https://proxy.example.com/v1',
        enabled: true,
        models: [{
          id: 'custom-model',
          name: 'Custom Model',
          enabled: true,
          capabilities: ['tools'],
          maxOutputTokens: 128000,
          ...extra,
        }],
      }],
    }
  }

  it('accepts strictTools on google-generative-ai, openai-responses and openai-chat-completions', () => {
    for (const api of ['google-generative-ai', 'openai-responses', 'openai-chat-completions']) {
      expect(() => validateSettingsSchema(settingsWithModel(api, { strictTools: true }))).not.toThrow()
      expect(() => validateSettingsSchema(settingsWithModel(api, { strictTools: false }))).not.toThrow()
    }
  })

  it('rejects strictTools on anthropic-messages or non-boolean values', () => {
    expect(captureCode(() => validateSettingsSchema(settingsWithModel('anthropic-messages', { strictTools: true }))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(captureCode(() => validateSettingsSchema(settingsWithModel('google-generative-ai', { strictTools: 'true' }))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })

  it('accepts promptCacheKeyMode on openai-responses and openai-chat-completions and rejects elsewhere', () => {
    for (const api of ['openai-responses', 'openai-chat-completions']) {
      for (const mode of ['auto', 'enabled', 'disabled']) {
        expect(() => validateSettingsSchema(settingsWithModel(api, { promptCacheKeyMode: mode }))).not.toThrow()
      }
    }
    expect(captureCode(() => validateSettingsSchema(settingsWithModel('anthropic-messages', { promptCacheKeyMode: 'enabled' }))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(captureCode(() => validateSettingsSchema(settingsWithModel('google-generative-ai', { promptCacheKeyMode: 'enabled' }))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(captureCode(() => validateSettingsSchema(settingsWithModel('openai-responses', { promptCacheKeyMode: 'always' }))))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
    expect(captureCode(() => assertNoCredentials({ version: 1, promptCacheKeyMode: 'enabled' })))
      .toBe(STORAGE_ERROR_CODES.SETTINGS_INVALID)
  })
})


import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { STORAGE_ERROR_CODES } from '@keiko/protocol'
import {
  assertNoCredentials,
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

describe('SettingsManager browser settings', () => {
  it('accepts omitted settings, automatic discovery and syntactically valid explicit overrides', () => {
    for (const browser of [undefined, {}, { enabled: false, idleShutdownMinutes: 0 }, { videoBackend: 'selkies' }, {
      selkies: {},
    }, {
      videoBackend: 'selkies', selkies: { executablePath: '/opt/selkies' },
    }, {
      enabled: true, product: 'edge', idleShutdownMinutes: 30, downloadSource: 'china',
    }, {
      enabled: true, product: 'chrome', idleShutdownMinutes: 30, downloadSource: 'global',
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


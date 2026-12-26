import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveDesktopEnvironment, resolveStandardDataRoot } from '../src/main/env.js'
import {
  buildGatewayChildEnvironment,
  DesktopSettingsStore,
  normalizeDesktopPreferences,
  normalizeProxyUrl,
  type SecretCipher,
} from '../src/main/settings.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-desktop-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Desktop standard directories & environment isolation', () => {
  it('resolves ~/.keiko for production and ~/.keiko-dev for development by default', () => {
    expect(resolveStandardDataRoot('production')).toBe(path.join(os.homedir(), '.keiko'))
    expect(resolveStandardDataRoot('development')).toBe(path.join(os.homedir(), '.keiko-dev'))
    expect(resolveStandardDataRoot('production', '~/custom-keiko')).toBe(path.join(os.homedir(), 'custom-keiko'))
  })

  it('isolates packaged production vs local development userData, ports, and signing mode', () => {
    const resourcesDir = makeTempDir()
    fs.writeFileSync(
      path.join(resourcesDir, 'desktop-build-meta.json'),
      JSON.stringify({ appVersion: '0.3.5', target: 'darwin-arm64', signingMode: 'signed', channel: 'beta', source: 'newrankcn' }),
    )

    const prod = resolveDesktopEnvironment({ isPackaged: true, resourcesPath: resourcesDir, env: {} })
    const dev = resolveDesktopEnvironment({
      isPackaged: false,
      resourcesPath: resourcesDir,
      argv: ['electron', '.', '--keiko-env=development'],
      env: {},
    })

    expect(prod.environment).toBe('production')
    expect(prod.userDataFolderName).toBe('Keiko')
    expect(prod.defaultPort).toBe(16369)
    expect(prod.dataRoot).toBe(path.join(os.homedir(), '.keiko'))
    expect(prod.signingMode).toBe('signed')
    expect(prod.defaultUpdateChannel).toBe('beta')
    expect(prod.defaultUpdateSource).toBe('newrankcn')

    expect(dev.environment).toBe('development')
    expect(dev.userDataFolderName).toBe('Keiko-Dev')
    expect(dev.defaultPort).toBe(16370)
    expect(dev.dataRoot).toBe(path.join(os.homedir(), '.keiko-dev'))
    expect(dev.signingMode).toBe('unsigned')
  })
})

describe('Desktop settings & gateway child environment', () => {
  it('validates proxy URLs and encrypts credentialed proxy via SecretCipher', () => {
    expect(normalizeProxyUrl('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(normalizeProxyUrl('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    expect(normalizeProxyUrl('javascript:alert(1)')).toBe('')
    expect(normalizeProxyUrl('http://127.0.0.1:7890\nINJECT=1')).toBe('')

    const cipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
    }

    const dir = makeTempDir()
    const store = new DesktopSettingsStore(dir, {}, cipher)
    store.updatePreferences({ proxyUrl: 'http://alice:secret@127.0.0.1:7890', closeBehavior: 'quit' })

    const rawFile = fs.readFileSync(path.join(dir, 'desktop-settings.json'), 'utf8')
    expect(rawFile).not.toContain('alice:secret')
    expect(rawFile).toContain('proxyUrlEncrypted')

    const reloaded = new DesktopSettingsStore(dir, {}, cipher)
    expect(reloaded.getPreferences().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
    expect(reloaded.getPreferences().closeBehavior).toBe('quit')
  })

  it('normalizes invalid preferences back to safe defaults', () => {
    const normalized = normalizeDesktopPreferences({
      closeBehavior: 'invalid' as 'tray',
      updateChannel: 'nightly' as 'stable',
      updateSource: 'evil' as 'github',
      globalShortcut: 'Cmd+Shift+K\n',
    })
    expect(normalized.closeBehavior).toBe('tray')
    expect(normalized.updateChannel).toBe('stable')
    expect(normalized.updateSource).toBe('github')
    expect(normalized.globalShortcut).toBe('')
    expect(normalized.notifications.enabled).toBe(true)
    expect(normalized.notifications.triggerPolicy).toBe('background_or_other_session')
  })

  it('persists desktop notification preferences and backfills legacy settings files', () => {
    const dir = makeTempDir()
    fs.writeFileSync(
      path.join(dir, 'desktop-settings.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          closeBehavior: 'tray',
          launchAtLogin: false,
          globalShortcut: '',
          updateChannel: 'stable',
          updateSource: 'github',
        },
      }),
    )

    const loaded = new DesktopSettingsStore(dir)
    expect(loaded.getPreferences().notifications.enabled).toBe(true)
    expect(loaded.getPreferences().notifications.events.approvalRequested).toBe(true)

    loaded.updatePreferences({
      notifications: {
        soundEnabled: false,
        showPreview: false,
        events: { runCompleted: false },
      },
    })

    const reloaded = new DesktopSettingsStore(dir)
    expect(reloaded.getPreferences().notifications).toEqual({
      enabled: true,
      triggerPolicy: 'background_or_other_session',
      soundEnabled: false,
      showPreview: false,
      events: {
        approvalRequested: true,
        questionRequested: true,
        runCompleted: false,
        runFailed: true,
        runInterrupted: true,
      },
    })
  })

  it('strips NODE_OPTIONS/ELECTRON_RUN_AS_NODE and injects standard KEIKO_* values', () => {
    const childEnv = buildGatewayChildEnvironment(
      {
        PATH: '/usr/bin',
        NODE_OPTIONS: '--inspect',
        ELECTRON_RUN_AS_NODE: '1',
        PORT: '9999',
        KEIKO_ENV: 'wrong',
        HOME: '/tmp/home',
      },
      {
        environment: 'development',
        dataRoot: '/tmp/home/.keiko-dev',
        ripgrepPath: '/opt/keiko/rg',
        proxyUrl: 'http://127.0.0.1:7890',
      },
    )

    expect(childEnv.NODE_OPTIONS).toBeUndefined()
    expect(childEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(childEnv.PORT).toBeUndefined()
    expect(childEnv.KEIKO_ENV).toBe('development')
    expect(childEnv.KEIKO_HOME).toBe('/tmp/home/.keiko-dev')
    expect(childEnv.KEIKO_RG_PATH).toBe('/opt/keiko/rg')
    expect(childEnv.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(childEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KEIKO_DISTRIBUTION_SOURCES } from '@keiko/protocol/gateway'
import { directRegistry, environmentDistributionSource } from '../src/infrastructure/registry-download.js'
import { changeUpdatePreferences, readUpdatePreferences } from '../src/infrastructure/update-preferences.js'
import { SystemSettingsService } from '../src/infrastructure/system-settings-service.js'

const tempDirs: string[] = []
const originalRegistry = process.env.KEIKO_REGISTRY
const originalSource = process.env.KEIKO_SOURCE

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-settings-source-test-')))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  if (originalRegistry === undefined) delete process.env.KEIKO_REGISTRY
  else process.env.KEIKO_REGISTRY = originalRegistry
  if (originalSource === undefined) delete process.env.KEIKO_SOURCE
  else process.env.KEIKO_SOURCE = originalSource
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Distribution source presets and preferences', () => {
  it('resolves preset names and custom HTTPS URLs via directRegistry and environmentDistributionSource', () => {
    expect(directRegistry('github')).toBe(KEIKO_DISTRIBUTION_SOURCES.github)
    expect(directRegistry('newrankcn')).toBe(KEIKO_DISTRIBUTION_SOURCES.newrankcn)
    expect(directRegistry('https://mirror.example.com/keiko')).toBe('https://mirror.example.com/keiko/')
    expect(() => directRegistry('http://mirror.example.com/keiko')).toThrow()

    delete process.env.KEIKO_REGISTRY
    delete process.env.KEIKO_SOURCE
    expect(environmentDistributionSource()).toBeUndefined()

    process.env.KEIKO_SOURCE = 'newrankcn'
    expect(environmentDistributionSource()).toBe(KEIKO_DISTRIBUTION_SOURCES.newrankcn)

    process.env.KEIKO_REGISTRY = 'github'
    expect(environmentDistributionSource()).toBe(KEIKO_DISTRIBUTION_SOURCES.github)

    delete process.env.KEIKO_REGISTRY
    process.env.KEIKO_SOURCE = 'unknown-source'
    expect(() => environmentDistributionSource()).toThrow()
  })

  it('persists optional source in update preferences while staying backward compatible with legacy files', () => {
    const dir = createTempDir()
    const file = path.join(dir, 'config/update.json')

    // 旧版偏好文件不含 source 字段，读取时应正常兼容。
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      channel: 'beta',
      registry: 'https://github.com/newrankcn/keiko/releases/',
      sourceType: 'oss-distribution',
    }))
    const legacy = readUpdatePreferences(file)
    expect(legacy).toEqual({
      version: 1,
      channel: 'beta',
      registry: 'https://github.com/newrankcn/keiko/releases/',
      sourceType: 'oss-distribution',
    })

    // 写入显式官方源后可正确回读。
    const saved = changeUpdatePreferences(file, () => ({
      version: 1,
      channel: 'stable',
      registry: KEIKO_DISTRIBUTION_SOURCES.newrankcn,
      source: 'newrankcn',
      sourceType: 'oss-distribution',
    }))
    expect(saved.source).toBe('newrankcn')
    expect(readUpdatePreferences(file)?.source).toBe('newrankcn')

    // 非法 source 字段应被拒绝。
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      channel: 'stable',
      registry: KEIKO_DISTRIBUTION_SOURCES.github,
      source: 'evil',
    }))
    expect(() => readUpdatePreferences(file)).toThrow()
  })

  it('validates UpdateSystemSettingsInput fields and rejects OSS source switching on npm/dev installations', () => {
    const dir = createTempDir()
    const service = new SystemSettingsService(dir, '0.2.14')

    const initial = service.getSettings()
    expect(initial.sourceType).toBe('npm')
    expect(initial.source).toBeUndefined()

    // 空对象、未知字段、非法通道或非法源均拒绝。
    expect(() => service.updateSettings({})).toThrow()
    expect(() => service.updateSettings({ channel: 'stable', extra: true } as never)).toThrow()
    expect(() => service.updateSettings({ channel: 'nightly' as never })).toThrow()
    expect(() => service.updateSettings({ source: 'evil' as never })).toThrow()

    // 普通 npm / 源码模式下不允许切换 OSS 更新源，但允许保存通道与校验乐观锁。
    expect(() => service.updateSettings({ source: 'newrankcn' })).toThrow()
    const updated = service.updateSettings({ channel: 'beta' }, initial.revision)
    expect(updated.channel).toBe('beta')
    expect(updated.revision).not.toBe(initial.revision)
    expect(() => service.updateSettings({ channel: 'alpha' }, initial.revision)).toThrow()
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import { ExtensionManager, LEGACY_EXTENSIONS_MIGRATION_MARKER } from '../src/infrastructure/extension-manager.js'
import type { SettingsManager } from '../src/infrastructure/settings-manager.js'
import { initializeStorageDirectories, resolveStoragePaths } from '../src/infrastructure/storage-path.js'

// extension-package-tools 在模块顶层调用 import.meta.resolve，Vitest SSR 环境未提供该方法；本测试仅验证目录整理。
vi.mock('../src/infrastructure/extension-package-tools.js', () => ({
  prepareExtensionPackage: vi.fn(),
}))

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createManagerFixture() {
  const dataRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-ext-storage-test-')))
  tempDirs.push(dataRoot)
  const paths = resolveStoragePaths({ dataRoot, env: 'production' })
  initializeStorageDirectories(paths)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const settings = {} as unknown as SettingsManager
  const facts = { listExtensions: () => [] } as unknown as SqliteGlobalStore
  const manager = new ExtensionManager(paths, settings, facts, logger)
  return { dataRoot, paths, logger, manager }
}

describe('Extension storage reconciliation without data/extensions compatibility', () => {
  it('ignores legacy data/extensions directory without copying files or writing a migration marker', async () => {
    const { paths, manager } = createManagerFixture()
    const legacyPackageFile = path.join(paths.dataPath, 'extensions', '%40example%2Flegacy', 'packages', '1.0.0', 'digest-1', 'index.js')
    const legacyDataFile = path.join(paths.dataPath, 'extensions', '%40example%2Flegacy', 'data', 'state.json')
    fs.mkdirSync(path.dirname(legacyPackageFile), { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.dirname(legacyDataFile), { recursive: true, mode: 0o700 })
    fs.writeFileSync(legacyPackageFile, 'export {}\n', { mode: 0o600 })
    fs.writeFileSync(legacyDataFile, '{"ok":true}\n', { mode: 0o600 })

    await manager.reconcileManagement()

    expect(fs.existsSync(path.join(paths.extensionsPath, '%40example%2Flegacy'))).toBe(false)
    expect(fs.existsSync(path.join(paths.extensionsPath, LEGACY_EXTENSIONS_MIGRATION_MARKER))).toBe(false)
    expect(fs.existsSync(legacyPackageFile)).toBe(true)
    expect(fs.existsSync(legacyDataFile)).toBe(true)
  })

  it('removes leftover legacy migration marker file without touching extension directories', async () => {
    const { paths, logger, manager } = createManagerFixture()
    const markerPath = path.join(paths.extensionsPath, LEGACY_EXTENSIONS_MIGRATION_MARKER)
    const activeDataFile = path.join(paths.extensionsPath, '%40example%2Factive', 'data', 'state.json')
    fs.writeFileSync(markerPath, '{"version":1,"source":"data/extensions"}\n', { mode: 0o600 })
    fs.mkdirSync(path.dirname(activeDataFile), { recursive: true, mode: 0o700 })
    fs.writeFileSync(activeDataFile, '{"active":true}\n', { mode: 0o600 })

    await manager.reconcileManagement()

    expect(fs.existsSync(markerPath)).toBe(false)
    expect(fs.existsSync(activeDataFile)).toBe(true)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('skips non-regular legacy migration marker entries and logs a warning instead of failing', async () => {
    const { paths, logger, manager } = createManagerFixture()
    const markerPath = path.join(paths.extensionsPath, LEGACY_EXTENSIONS_MIGRATION_MARKER)
    fs.mkdirSync(markerPath, { mode: 0o700 })

    await manager.reconcileManagement()

    expect(fs.lstatSync(markerPath).isDirectory()).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith('extension.storage.legacy_marker.skipped', {
      path: markerPath,
      reason: 'not_regular_file',
    })
  })
})

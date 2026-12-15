import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installManagedSelkies, readInstalledSelkies, uninstallManagedBrowserFiles } from '../src/infrastructure/browser/installer.js'
import { detectSelkies } from '../src/infrastructure/browser/environment.js'

// 用可控的小文件替代官方二进制，保留完整的下载、校验与原子替换流程。
const fixture = vi.hoisted(() => '#!/bin/sh\necho "selkies 2.3.0"\n')
vi.mock('../src/infrastructure/browser/catalog.js', async importOriginal => {
  const catalog = await importOriginal<typeof import('../src/infrastructure/browser/catalog.js')>()
  return { ...catalog, SELKIES_ARTIFACT: {
    ...catalog.SELKIES_ARTIFACT, size: fixture.length, sha256: createHash('sha256').update(fixture).digest('hex'),
  } }
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('Selkies private installer', () => {
  it('keeps a verified display binary on failure or cancellation and removes it on browser uninstall', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-selkies-install-'))
    roots.push(root)
    const installPath = path.join(root, 'browser', 'installed')
    const verify = vi.fn(async (executablePath: string) => Boolean((await detectSelkies({ settings: { executablePath } })).target))
    const options = { installPath, url: 'https://official.example/selkies', verify }
    await installManagedSelkies({ ...options, fetchImpl: async () => new Response(fixture) })
    const executable = readInstalledSelkies(installPath)!
    expect(fs.statSync(executable).mode & 0o777).toBe(0o700)
    const bad = vi.fn(async () => new Response(fixture.replace('2.3', '3.3')))
    await expect(installManagedSelkies({ ...options, fetchImpl: bad })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })
    expect(bad).toHaveBeenCalledOnce()
    expect(verify).toHaveBeenCalledOnce()
    const controller = new AbortController()
    await expect(installManagedSelkies({
      ...options, signal: controller.signal, fetchImpl: async () => new Response(fixture),
      verify: async () => { controller.abort(); return true },
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fs.readFileSync(executable, 'utf8')).toBe(fixture)
    expect(fs.readdirSync(path.dirname(executable))).toEqual([path.basename(executable)])
    const explicit = await detectSelkies({ installPath, settings: { executablePath: path.join(root, 'missing') } })
    expect(explicit.target).toBeUndefined()
    uninstallManagedBrowserFiles(installPath)
    expect(fs.existsSync(executable)).toBe(false)
  })
})

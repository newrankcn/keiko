import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installStandardSelkies,
  readStandardBrowserRecord,
  uninstallStandardBrowser,
} from '../src/infrastructure/browser/installer.js'
import { detectSelkies } from '../src/infrastructure/browser/environment.js'

// 用可控的小文件替代官方二进制，保留完整的下载、校验与标准路径原子替换流程。
const fixture = vi.hoisted(() => '#!/bin/sh\necho "selkies 2.3.0"\n')
vi.mock('../src/infrastructure/browser/catalog.js', async importOriginal => {
  const catalog = await importOriginal<typeof import('../src/infrastructure/browser/catalog.js')>()
  return { ...catalog, SELKIES_ARTIFACT: {
    ...catalog.SELKIES_ARTIFACT, size: fixture.length, sha256: createHash('sha256').update(fixture).digest('hex'),
  } }
})

const standardInstaller = {
  sudoPath: '/usr/bin/sudo',
  aptGetPath: '/usr/bin/apt-get',
  installPath: '/usr/bin/install',
  mvPath: '/usr/bin/mv',
  rmPath: '/usr/bin/rm',
  envPath: '/usr/bin/env',
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('Selkies standard installer', () => {
  it('verifies downloaded binary, installs to /usr/local/bin/selkies, records standard install and removes it on uninstall', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-selkies-install-'))
    roots.push(root)
    const installPath = path.join(root, 'browser', 'installed')
    const cachePath = path.join(root, 'cache')
    const commands: Array<{ file: string; args: readonly string[] }> = []
    const runCommand = vi.fn(async (file: string, args: readonly string[]) => {
      commands.push({ file, args })
      return { code: 0, signal: null, output: '' }
    })
    const verify = vi.fn(async (executablePath: string) => Boolean((await detectSelkies({ settings: { executablePath } })).target))
    const options = { installPath, installer: standardInstaller, url: 'https://official.example/selkies', verify, runCommand }

    await installStandardSelkies({ ...options, fetchImpl: async () => new Response(fixture) })
    const record = readStandardBrowserRecord(installPath)
    expect(record?.selkies?.version).toBe('2.3.0')
    expect(commands.some(c => c.args.includes('/usr/local/bin/selkies'))).toBe(true)

    const bad = vi.fn(async () => new Response(fixture.replace('2.3', '3.3')))
    await expect(installStandardSelkies({ ...options, fetchImpl: bad })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })
    expect(bad).toHaveBeenCalledOnce()
    expect(verify).toHaveBeenCalledOnce()

    const controller = new AbortController()
    await expect(installStandardSelkies({
      ...options, signal: controller.signal, fetchImpl: async () => new Response(fixture),
      verify: async () => { controller.abort(); return true },
    })).rejects.toMatchObject({ name: 'AbortError' })

    const explicit = await detectSelkies({ stateHome: path.join(cachePath, 'selkies'), settings: { executablePath: path.join(root, 'missing') } })
    expect(explicit.target).toBeUndefined()

    commands.length = 0
    await uninstallStandardBrowser({ installPath, cachePath, installer: standardInstaller, runCommand })
    expect(readStandardBrowserRecord(installPath)).toBeNull()
    expect(commands).toEqual([
      { file: '/usr/bin/sudo', args: ['-n', '--', '/usr/bin/rm', '-f', '--', '/usr/local/bin/selkies'] },
    ])
  })
})

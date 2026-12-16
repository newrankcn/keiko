import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STANDARD_CHROME_COMPANION_PACKAGES, STANDARD_SELKIES_EXECUTABLE } from '../src/infrastructure/browser/catalog.js'
import {
  buildAptInstallArgs,
  buildAptSudoArgs,
  buildAptUpdateArgs,
  buildStandardChromeAptRemoveArgs,
  installLinuxAptDependencies,
  installStandardChromeDeb,
  installStandardSelkiesBinary,
  parseDpkgInstalledPackages,
  probeLinuxAptDependencies,
  probeLinuxStandardInstaller,
  uninstallStandardChromePackage,
  uninstallStandardSelkiesBinary,
} from '../src/infrastructure/browser/system-dependencies.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Linux APT browser system dependencies', () => {
  it('parses installed packages and virtual Provides from dpkg-query output while ignoring uninstalled rows', () => {
    const installed = parseDpkgInstalledPackages([
      'libnss3\tinstalled\t',
      'libasound2t64\tinstalled\tlibasound2 (= 1.2.11-1build2)',
      'libatk1.0-0t64\tinstalled\tlibatk1.0-0:amd64 (= 2.52.0-1build1)',
      'libcups2t64\tconfig-files\tlibcups2 (= 2.4.7)',
      'fonts-noto-cjk\tinstalled\tfonts-japanese-gothic, fonts-japanese-mincho',
      'libgbm1\tnot-installed\t',
    ].join('\n'))

    expect(installed.has('libnss3')).toBe(true)
    expect(installed.has('libasound2t64')).toBe(true)
    expect(installed.has('libasound2')).toBe(true)
    expect(installed.has('libatk1.0-0t64')).toBe(true)
    expect(installed.has('libatk1.0-0')).toBe(true)
    expect(installed.has('fonts-noto-cjk')).toBe(true)
    expect(installed.has('libcups2t64')).toBe(false)
    expect(installed.has('libcups2')).toBe(false)
    expect(installed.has('libgbm1')).toBe(false)
  })

  it('probes missing Ubuntu 24 packages and detects passwordless sudo with env wrapper or direct apt-get', async () => {
    const executables = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      dpkgQueryPath: '/usr/bin/dpkg-query',
      envPath: '/usr/bin/env',
    }
    const dpkgOutput = [
      'libnss3\tinstalled\t',
      'libnspr4\tinstalled\t',
      'libdrm2\tinstalled\t',
      'libxkbcommon0\tinstalled\t',
      'bubblewrap\tinstalled\t',
      'xz-utils\tinstalled\t',
      'ca-certificates\tinstalled\t',
    ].join('\n')

    const envAllowed = await probeLinuxAptDependencies({
      distribution: { id: 'ubuntu', versionId: '24.04' },
      resolveExecutables: async () => executables,
      runProbe: async (file, args) => {
        if (file === executables.dpkgQueryPath) return { ok: true, stdout: dpkgOutput }
        if (file === executables.sudoPath && args[0] === '-n' && args[1] === '-l' && args[3] === executables.envPath) {
          return { ok: true, stdout: '/usr/bin/env ...' }
        }
        return { ok: false, stdout: '' }
      },
    })
    expect(envAllowed).toBeDefined()
    expect(envAllowed?.envPath).toBe('/usr/bin/env')
    expect(envAllowed?.packages).toContain('libasound2t64')
    expect(envAllowed?.packages).toContain('libatk1.0-0t64')
    expect(envAllowed?.packages).toContain('libcups2t64')
    expect(envAllowed?.packages).not.toContain('libnss3')
    expect(envAllowed?.packages).not.toContain('bubblewrap')

    const directOnly = await probeLinuxAptDependencies({
      distribution: { id: 'ubuntu', versionId: '24.04' },
      resolveExecutables: async () => executables,
      runProbe: async (file, args) => {
        if (file === executables.dpkgQueryPath) return { ok: true, stdout: dpkgOutput }
        if (file === executables.sudoPath && args[0] === '-n' && args[1] === '-l' && args[3] === executables.aptGetPath) {
          return { ok: true, stdout: '/usr/bin/apt-get ...' }
        }
        return { ok: false, stdout: '' }
      },
    })
    expect(directOnly).toBeDefined()
    expect(directOnly?.envPath).toBeUndefined()
    expect(directOnly?.aptGetPath).toBe('/usr/bin/apt-get')

    const noSudo = await probeLinuxAptDependencies({
      distribution: { id: 'ubuntu', versionId: '24.04' },
      resolveExecutables: async () => executables,
      runProbe: async (file) => file === executables.dpkgQueryPath
        ? { ok: true, stdout: dpkgOutput }
        : { ok: false, stdout: '' },
    })
    expect(noSudo).toBeUndefined()
  })

  it('skips sudo probing completely when all required packages are already installed', async () => {
    const runProbe = vi.fn(async () => ({
      ok: true,
      stdout: [
        'libnss3', 'libnspr4', 'libatk1.0-0t64', 'libatk-bridge2.0-0t64', 'libatspi2.0-0t64',
        'libcups2t64', 'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3',
        'libxrandr2', 'libgbm1', 'libasound2t64', 'libpango-1.0-0', 'libcairo2',
        'libwayland-client0', 'fontconfig', 'fonts-noto-cjk', 'bubblewrap', 'xz-utils', 'ca-certificates',
      ].map(name => `${name}\tinstalled\t`).join('\n'),
    }))
    const target = await probeLinuxAptDependencies({
      distribution: { id: 'ubuntu', versionId: '24.04' },
      resolveExecutables: async () => ({
        sudoPath: '/usr/bin/sudo',
        aptGetPath: '/usr/bin/apt-get',
        dpkgQueryPath: '/usr/bin/dpkg-query',
        envPath: '/usr/bin/env',
      }),
      runProbe,
    })
    expect(target).toBeUndefined()
    expect(runProbe).toHaveBeenCalledTimes(1)
  })

  it('runs non-interactive apt-get update then install for whitelisted packages and rejects unknown names', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const target = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      envPath: '/usr/bin/env',
      packages: ['libgbm1', 'libasound2t64', 'fonts-noto-cjk'],
    }
    await installLinuxAptDependencies(target, {
      runCommand: async (file, args) => {
        calls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })
    expect(calls).toEqual([
      { file: '/usr/bin/sudo', args: buildAptSudoArgs(target, buildAptUpdateArgs()) },
      { file: '/usr/bin/sudo', args: buildAptSudoArgs(target, buildAptInstallArgs(target.packages)) },
    ])

    await expect(installLinuxAptDependencies({
      ...target,
      packages: ['libgbm1', 'evil-package'],
    }, {
      runCommand: async () => ({ code: 0, signal: null, output: '' }),
    })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })

    const logged: Array<{ level: string; message: string; extra?: unknown }> = []
    await expect(installLinuxAptDependencies(target, {
      logger: { log: (level, _component, message, extra) => logged.push({ level, message, extra }) },
      runCommand: async () => ({ code: 100, signal: null, output: 'E: Unable to fetch some archives' }),
    })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })
    expect(logged).toContainEqual(expect.objectContaining({
      level: 'error',
      message: '执行 Linux 浏览器标准安装命令失败',
      extra: expect.objectContaining({ stage: 'update', exitCode: 100 }),
    }))
  })

  it('probes standard installer privileges and installs Chrome DEB + Selkies to standard Linux directories', async () => {
    const executables = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      installPath: '/usr/bin/install',
      mvPath: '/usr/bin/mv',
      rmPath: '/usr/bin/rm',
      envPath: '/usr/bin/env',
    }
    const installer = await probeLinuxStandardInstaller({
      resolveExecutables: async () => executables,
      runProbe: async () => ({ ok: true, stdout: '' }),
    })
    expect(installer).toEqual(executables)

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-std-browser-'))
    tempDirs.push(root)
    const debPath = path.join(root, 'google-chrome-stable_159.0.8154.58-1_amd64.deb')
    fs.writeFileSync(debPath, 'fake-deb')
    const defaultsPath = path.join(root, 'etc-default', 'google-chrome')

    const chromeCalls: Array<{ file: string; args: readonly string[] }> = []
    await installStandardChromeDeb(installer!, debPath, {
      defaultsFilePath: defaultsPath,
      stagingBaseDir: root,
      runCommand: async (file, args) => {
        chromeCalls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })
    expect(chromeCalls.map(c => c.args)).toEqual([
      ['-n', '--', '/usr/bin/install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', path.dirname(defaultsPath)],
      ['-n', '--', '/usr/bin/install', '-o', 'root', '-g', 'root', '-m', '0644', expect.stringContaining('google-chrome.defaults'), defaultsPath],
      buildAptSudoArgs(installer!, buildAptUpdateArgs()),
      expect.arrayContaining(['--allow-downgrades', '--no-install-recommends', ...STANDARD_CHROME_COMPANION_PACKAGES]),
    ])
    expect(fs.readdirSync(root).filter(name => name.startsWith('keiko-browser-deb-'))).toEqual([])

    const selkiesCalls: Array<{ file: string; args: readonly string[] }> = []
    const stagedSelkies = path.join(root, 'selkies-2.3.0-x86_64')
    fs.writeFileSync(stagedSelkies, '#!/bin/sh\necho "selkies 2.3.0"\n')
    await installStandardSelkiesBinary(installer!, stagedSelkies, {
      runCommand: async (file, args) => {
        selkiesCalls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })
    expect(selkiesCalls).toEqual([
      { file: '/usr/bin/sudo', args: ['-n', '--', '/usr/bin/install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', '/usr/local/bin'] },
      { file: '/usr/bin/sudo', args: ['-n', '--', '/usr/bin/install', '-o', 'root', '-g', 'root', '-m', '0755', stagedSelkies, expect.stringMatching(/^\/usr\/local\/bin\/\.selkies-.*\.tmp$/)] },
      { file: '/usr/bin/sudo', args: ['-n', '--', '/usr/bin/mv', '-f', '--', expect.stringMatching(/^\/usr\/local\/bin\/\.selkies-.*\.tmp$/), STANDARD_SELKIES_EXECUTABLE] },
    ])

    const uninstallCalls: Array<{ file: string; args: readonly string[] }> = []
    await uninstallStandardChromePackage(installer!, {
      runCommand: async (file, args) => {
        uninstallCalls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })
    await uninstallStandardSelkiesBinary(installer!, {
      runCommand: async (file, args) => {
        uninstallCalls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })
    expect(uninstallCalls).toEqual([
      { file: '/usr/bin/sudo', args: buildAptSudoArgs(installer!, buildStandardChromeAptRemoveArgs()) },
      { file: '/usr/bin/sudo', args: ['-n', '--', '/usr/bin/rm', '-f', '--', STANDARD_SELKIES_EXECUTABLE] },
    ])
  })
})

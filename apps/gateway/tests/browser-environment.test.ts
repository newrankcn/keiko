import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateLinuxSandboxPolicy,
  parseLddMissingLibraries,
  parseLinuxBrowserVersion,
  parseLinuxOsRelease,
  parseLocalX11DisplayNumber,
  resolveBrowserSelection,
  sortBrowserCandidates,
  type BrowserDiscovery,
} from '../src/infrastructure/browser/environment.js'
import { readBrowserPreferences, resolveBrowserPreferencesFile, writeBrowserPreferences } from '../src/infrastructure/browser/preferences.js'
import { buildManagedBrowserLaunchArgs, buildWildcardXauthorityBuffer, parseXvfbDisplayFdOutput } from '../src/infrastructure/browser/process.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'keiko-browser-env-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Browser environment discovery & preferences', () => {
  it('sorts system default browser first and resolves managed launch target cleanly', () => {
    const chrome = {
      executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      view: {
        id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '158.0.8127.108',
        isSystemDefault: false,
      },
    }
    const edge = {
      executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      view: {
        id: 'edge', product: 'edge' as const, name: 'Microsoft Edge', version: '158.0.4370.61',
        isSystemDefault: true,
      },
    }
    const sorted = sortBrowserCandidates([chrome, edge])
    expect(sorted.map(item => item.view.id)).toEqual(['edge', 'chrome'])

    const discovery: BrowserDiscovery = {
      environment: {
        platform: 'darwin', arch: 'arm64', osVersion: '27.2',
        browser: { product: 'edge', version: edge.view.version },
        browsers: sorted.map(item => item.view),
        issues: [],
      },
      candidates: sorted,
      baseIssues: [],
      interactive: true,
    }

    // 默认优先选择系统默认浏览器 Edge 的独立托管实例。
    const defaultSelected = resolveBrowserSelection(discovery)
    expect(defaultSelected.selection).toEqual({ browserId: 'edge' })
    expect(defaultSelected.target).toMatchObject({ product: 'edge', executable: edge.executable })
    expect(defaultSelected.environment.issues).toEqual([])

    // 显式选择 Chrome 时解析对应可执行文件。
    const chromeSelected = resolveBrowserSelection(discovery, { browserId: 'chrome' })
    expect(chromeSelected.selection).toEqual({ browserId: 'chrome' })
    expect(chromeSelected.target).toMatchObject({ product: 'chrome', executable: chrome.executable })

    // 宿主缺少图形会话或沙箱时保留选择但不生成启动目标。
    const unavailable = resolveBrowserSelection({
      ...discovery,
      baseIssues: ['virtual-display-missing'],
      interactive: false,
    }, { browserId: 'chrome' })
    expect(unavailable.selection).toEqual({ browserId: 'chrome' })
    expect(unavailable.target).toBeUndefined()
    expect(unavailable.environment.issues).toEqual(['virtual-display-missing'])
  })

  it('persists and reloads browser preferences atomically, ignoring legacy mode fields and corrupt files', () => {
    const dir = makeTempDir()
    const file = resolveBrowserPreferencesFile(dir)
    expect(readBrowserPreferences(file)).toBeNull()
    writeBrowserPreferences(file, { version: 1, browserId: 'edge', downloadSource: 'global' })
    expect(readBrowserPreferences(file)).toEqual({ version: 1, browserId: 'edge', downloadSource: 'global' })
    writeFileSync(file, JSON.stringify({ version: 1, browserId: 'chrome', downloadSource: 'invalid', mode: 'attach' }), 'utf8')
    expect(readBrowserPreferences(file)).toEqual({ version: 1, browserId: 'chrome' })
    writeFileSync(file, '{broken', 'utf8')
    expect(readBrowserPreferences(file)).toBeNull()
  })

  it('parses Linux os-release, browser version, local X11 display, Xvfb displayfd and wildcard Xauthority entries', () => {
    expect(parseLinuxOsRelease('NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n# comment\n')).toEqual({
      id: 'ubuntu',
      versionId: '24.04',
    })
    expect(parseLinuxOsRelease('ID="Debian"\n')).toEqual({ id: 'debian', versionId: '' })
    expect(parseLinuxOsRelease('VERSION_ID="24.04"\n')).toBeUndefined()

    expect(parseLinuxBrowserVersion('Google Chrome 136.0.7103.92')).toEqual({ product: 'chrome', version: '136.0.7103.92' })
    expect(parseLinuxBrowserVersion('Google Chrome for Testing 159.0.8154.59')).toEqual({ product: 'chrome', version: '159.0.8154.59' })
    expect(parseLinuxBrowserVersion('Microsoft Edge 138.0.3351.55')).toEqual({ product: 'edge', version: '138.0.3351.55' })
    expect(parseLinuxBrowserVersion('Chromium 137.0.7151.68 built on Ubuntu 24.04')).toEqual({ product: 'chromium', version: '137.0.7151.68' })
    expect(parseLinuxBrowserVersion('Google Chrome 135.0.7049.95')).toBeNull()
    expect(parseLinuxBrowserVersion('Mozilla Firefox 138.0.1')).toBeNull()

    expect(parseLocalX11DisplayNumber(':0')).toBe(0)
    expect(parseLocalX11DisplayNumber(':99')).toBe(99)
    expect(parseLocalX11DisplayNumber(':12.0')).toBe(12)
    expect(parseLocalX11DisplayNumber('localhost:10.0')).toBeNull()
    expect(parseLocalX11DisplayNumber('192.168.1.2:0')).toBeNull()
    expect(parseLocalX11DisplayNumber(undefined)).toBeNull()

    expect(parseXvfbDisplayFdOutput('99\n')).toBe(99)
    expect(parseXvfbDisplayFdOutput('0\r\n')).toBe(0)
    expect(parseXvfbDisplayFdOutput('70000\n')).toBeNull()
    expect(parseXvfbDisplayFdOutput('not-a-display\n')).toBeNull()

    const cookie = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const xauth = buildWildcardXauthorityBuffer(cookie)
    expect(xauth.length).toBe(44)
    expect(xauth.readUInt16BE(0)).toBe(0xffff) // FamilyWild
    expect(xauth.readUInt16BE(2)).toBe(0)      // address_length
    expect(xauth.readUInt16BE(4)).toBe(0)      // number_length
    expect(xauth.readUInt16BE(6)).toBe(18)     // MIT-MAGIC-COOKIE-1 length
    expect(xauth.subarray(8, 26).toString('ascii')).toBe('MIT-MAGIC-COOKIE-1')
    expect(xauth.readUInt16BE(26)).toBe(16)    // cookie length
    expect(xauth.subarray(28, 44).equals(cookie)).toBe(true)
    expect(() => buildWildcardXauthorityBuffer(Buffer.alloc(8))).toThrow(RangeError)
  })

  it('parses Linux ldd missing shared libraries and blocks startup per selected candidate', () => {
    const lddOutput = [
      '\tlinux-vdso.so.1 (0x00007fff12345000)',
      '\tlibnss3.so => not found',
      '\tlibgbm.so.1 => not found',
      '\tlibnss3.so => not found',
      '\t/unsafe/path.so => not found',
      '\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f0000000000)',
    ].join('\n')
    expect(parseLddMissingLibraries(lddOutput)).toEqual(['libgbm.so.1', 'libnss3.so'])

    const brokenManaged = {
      executable: '/data/browser/installed/chrome/159.0.8154.59/chrome-linux64/chrome',
      view: {
        id: 'managed-chrome', product: 'chrome' as const, name: '内置 Chrome（托管）',
        version: '159.0.8154.59', isSystemDefault: false, managed: true,
      },
      missingLibraries: ['libgbm.so.1', 'libnss3.so'],
    }
    const readySystem = {
      executable: '/usr/bin/google-chrome-stable',
      view: {
        id: 'chrome', product: 'chrome' as const, name: 'Google Chrome',
        version: '158.0.8127.108', isSystemDefault: false,
      },
    }
    const sorted = sortBrowserCandidates([brokenManaged, readySystem])
    expect(sorted.map(item => item.view.id)).toEqual(['chrome', 'managed-chrome'])

    const discovery: BrowserDiscovery = {
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        distribution: { id: 'ubuntu', versionId: '24.04' },
        browser: { product: 'chrome', version: readySystem.view.version },
        browsers: sorted.map(item => item.view),
        issues: [],
      },
      candidates: sorted,
      baseIssues: [],
      interactive: true,
    }

    const blocked = resolveBrowserSelection(discovery, { browserId: 'managed-chrome' })
    expect(blocked.target).toBeUndefined()
    expect(blocked.environment.issues).toEqual(['missing-shared-libraries'])
    expect(blocked.environment.missingLibraries).toEqual(['libgbm.so.1', 'libnss3.so'])

    const healthy = resolveBrowserSelection(discovery, { browserId: 'chrome' })
    expect(healthy.target).toMatchObject({ executable: readySystem.executable, product: 'chrome' })
    expect(healthy.environment.issues).toEqual([])
    expect(healthy.environment.missingLibraries).toBeUndefined()
  })

  it('evaluates Linux sandbox fallback policy for AppArmor/container restrictions and builds launch args', () => {
    // 仍拒绝 root 账号运行受管浏览器。
    expect(evaluateLinuxSandboxPolicy({
      uid: 0,
      inContainer: false,
    })).toEqual({ ready: false, disableSandbox: false })

    // 普通非受限 Linux 宿主保持默认沙箱启用。
    expect(evaluateLinuxSandboxPolicy({
      uid: 1000,
      unprivilegedUsernsClone: '1',
      apparmorRestrictUserns: '0',
      inContainer: false,
    })).toEqual({ ready: true, disableSandbox: false })

    // Ubuntu 24.04/26.04 AppArmor 限制、unprivileged_userns_clone=0 或容器环境自动降级。
    expect(evaluateLinuxSandboxPolicy({
      uid: 1000,
      unprivilegedUsernsClone: '1',
      apparmorRestrictUserns: '1',
      inContainer: false,
    })).toEqual({ ready: true, disableSandbox: true, reason: 'apparmor-userns-restricted' })

    expect(evaluateLinuxSandboxPolicy({
      uid: 1000,
      unprivilegedUsernsClone: '0',
      inContainer: false,
    })).toEqual({ ready: true, disableSandbox: true, reason: 'unprivileged-userns-disabled' })

    expect(evaluateLinuxSandboxPolicy({
      uid: 1000,
      inContainer: true,
    })).toEqual({ ready: true, disableSandbox: true, reason: 'container-environment' })

    const normalLinuxArgs = buildManagedBrowserLaunchArgs({
      platform: 'linux',
      profilePath: '/data/profile',
    })
    expect(normalLinuxArgs).toContain('--ozone-platform=x11')
    expect(normalLinuxArgs).not.toContain('--no-sandbox')
    expect(normalLinuxArgs).not.toContain('--disable-setuid-sandbox')

    const fallbackLinuxArgs = buildManagedBrowserLaunchArgs({
      platform: 'linux',
      profilePath: '/data/profile',
      kiosk: true,
      disableSandbox: true,
    })
    expect(fallbackLinuxArgs).toContain('--kiosk')
    expect(fallbackLinuxArgs).toContain('--no-sandbox')
    expect(fallbackLinuxArgs).toContain('--disable-setuid-sandbox')

    const macArgs = buildManagedBrowserLaunchArgs({
      platform: 'darwin',
      profilePath: '/data/profile',
      disableSandbox: true,
    })
    expect(macArgs).not.toContain('--no-sandbox')
    expect(macArgs).not.toContain('--ozone-platform=x11')
  })
})

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  browserLanguageLabel, evaluateLinuxSandboxPolicy, inspectLddOutput,
  LINUX_CHROME_EXECUTABLE_PATHS,
  parseLddMissingLibraries,
  parseLinuxBrowserVersion,
  parseLinuxOsRelease,
  resolveBrowserSelection,
  sortBrowserCandidates,
  type BrowserDiscovery,
} from '../src/infrastructure/browser/environment.js'
import { STANDARD_CHROME_EXECUTABLE } from '../src/infrastructure/browser/catalog.js'
import { readBrowserPreferences, resolveBrowserPreferencesFile, writeBrowserPreferences } from '../src/infrastructure/browser/preferences.js'
import { browserCompositing, buildManagedBrowserLaunchArgs } from '../src/infrastructure/browser/process.js'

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
      executable: '/usr/bin/google-chrome',
      view: {
        id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '158.0.8127.108',
        isSystemDefault: false,
      },
    }
    const edge = {
      executable: '/usr/bin/microsoft-edge',
      view: {
        id: 'edge', product: 'edge' as const, name: 'Microsoft Edge', version: '158.0.4370.61',
        isSystemDefault: true,
      },
    }
    const sorted = sortBrowserCandidates([chrome, edge])
    expect(sorted.map(item => item.view.id)).toEqual(['edge', 'chrome'])

    const discovery: BrowserDiscovery = {
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        browser: { product: 'edge', version: edge.view.version },
        browsers: sorted.map(item => item.view),
        videoCodecs: ['h264'],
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

    const noSelkies = resolveBrowserSelection({
      ...discovery,
      environment: { ...discovery.environment, videoCodecs: [] },
      baseIssues: ['selkies-not-found'],
    })
    expect(noSelkies.target).toBeUndefined()
    expect(noSelkies.environment.issues).toEqual(['selkies-not-found'])

    // 宿主缺少 Selkies 或沙箱时保留选择但不生成启动目标。
    const unavailable = resolveBrowserSelection({
      ...discovery,
      baseIssues: ['sandbox-unavailable'],
      interactive: false,
    }, { browserId: 'chrome' })
    expect(unavailable.selection).toEqual({ browserId: 'chrome' })
    expect(unavailable.target).toBeUndefined()
    expect(unavailable.environment.issues).toEqual(['sandbox-unavailable'])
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

  it('parses Linux os-release and browser versions', () => {
    expect(parseLinuxOsRelease('NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n# comment\n')).toEqual({
      id: 'ubuntu',
      versionId: '24.04',
    })
    expect(parseLinuxOsRelease('ID="Debian"\n')).toEqual({ id: 'debian', versionId: '' })
    expect(parseLinuxOsRelease('VERSION_ID="24.04"\n')).toBeUndefined()
    expect(parseLinuxOsRelease('ID=/private/host')).toBeUndefined()
    expect(parseLinuxOsRelease('ID=ubuntu\nVERSION_ID=https://private.invalid')).toEqual({ id: 'ubuntu', versionId: '' })

    expect(parseLinuxBrowserVersion('Google Chrome 136.0.7103.92')).toEqual({ product: 'chrome', version: '136.0.7103.92' })
    expect(parseLinuxBrowserVersion('Google Chrome for Testing 159.0.8154.59')).toEqual({ product: 'chrome', version: '159.0.8154.59' })
    expect(parseLinuxBrowserVersion('Microsoft Edge 138.0.3351.55')).toEqual({ product: 'edge', version: '138.0.3351.55' })
    expect(parseLinuxBrowserVersion('Chromium 137.0.7151.68 built on Ubuntu 24.04')).toEqual({ product: 'chromium', version: '137.0.7151.68' })
    expect(parseLinuxBrowserVersion('Google Chrome 135.0.7049.95')).toBeNull()
    expect(parseLinuxBrowserVersion('Mozilla Firefox 138.0.1')).toBeNull()
  })

  it('失败、非动态程序及无法脱敏的缺失项均不能判为依赖完整', () => {
    for (const output of [undefined, '', 'not a dynamic executable', '/private/lib.so => not found']) {
      expect(inspectLddOutput(output)).toBeUndefined()
    }
    expect(inspectLddOutput('libc.so.6 => /lib/libc.so.6 (0x002323)')).toEqual([])
    expect(inspectLddOutput('libc.so.6 => not found')).toEqual(['libc.so.6'])
    expect(browserLanguageLabel('zh_CN.UTF-8')).toBe('zh_CN.UTF-8')
    expect(browserLanguageLabel('en_US.UTF-8 /secret')).toBeNull()
    expect(browserLanguageLabel('https://invalid.example/')).toBeNull()
  })

  it('仅从可信的合成特性与渲染器判断软硬件，未知特性不做推断', () => {
    const featureStatus = { gpu_compositing: 'enabled' }
    expect(browserCompositing({ featureStatus })).toBe('unknown')
    expect(browserCompositing({ featureStatus, auxAttributes: { glRenderer: 'Mesa llvmpipe' } })).toBe('software')
    expect(browserCompositing({ featureStatus, auxAttributes: { glRenderer: 'Intel Graphics' } })).toBe('hardware')
    expect(browserCompositing({ auxAttributes: { glRenderer: 'Intel Graphics' } })).toBe('unknown')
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
        videoCodecs: ['h264'],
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
    expect(normalLinuxArgs).toContain('--ozone-platform=wayland')
    expect(normalLinuxArgs).toContain('--start-maximized')
    expect(normalLinuxArgs).toContain('--disable-infobars')
    expect(normalLinuxArgs).toContain('--test-type=gpu')
    expect(normalLinuxArgs).toContain('--window-size=1280,800')
    expect(normalLinuxArgs).not.toContain('--kiosk')
    expect(normalLinuxArgs).not.toContain('--ozone-platform=x11')
    expect(normalLinuxArgs).not.toContain('--no-sandbox')
    expect(normalLinuxArgs).not.toContain('--disable-setuid-sandbox')

    const fallbackLinuxArgs = buildManagedBrowserLaunchArgs({
      platform: 'linux',
      profilePath: '/data/profile',
      viewport: { width: 960, height: 720 },
      disableSandbox: true,
    })
    expect(fallbackLinuxArgs).toContain('--window-size=960,720')
    expect(fallbackLinuxArgs).toContain('--start-maximized')
    expect(fallbackLinuxArgs).not.toContain('--kiosk')
    expect(fallbackLinuxArgs).toContain('--disable-infobars')
    expect(fallbackLinuxArgs).toContain('--test-type=gpu')
    expect(fallbackLinuxArgs).toContain('--no-sandbox')
    expect(fallbackLinuxArgs).toContain('--disable-setuid-sandbox')

    const macArgs = buildManagedBrowserLaunchArgs({
      platform: 'darwin',
      profilePath: '/data/profile',
      disableSandbox: true,
    })
    expect(macArgs).toContain('--disable-infobars')
    expect(macArgs).toContain('--test-type=gpu')
    expect(macArgs).not.toContain('--no-sandbox')
    expect(macArgs).not.toContain('--ozone-platform=wayland')
  })

  it('probes standard Linux Chrome ELF executable before wrapper script symlinks', () => {
    expect(LINUX_CHROME_EXECUTABLE_PATHS[0]).toBe(STANDARD_CHROME_EXECUTABLE)
    expect(LINUX_CHROME_EXECUTABLE_PATHS).toContain('/usr/bin/google-chrome-stable')
    expect(LINUX_CHROME_EXECUTABLE_PATHS).toContain('/usr/bin/google-chrome')
  })
})

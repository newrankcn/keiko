import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseDevToolsActivePort,
  parseLinuxBrowserVersion,
  parseLinuxOsRelease,
  parseLocalX11DisplayNumber,
  parseSingletonLockPid,
  probeDevToolsActivePort,
  resolveBrowserSelection,
  sortBrowserCandidates,
  type BrowserDiscovery,
} from '../src/infrastructure/browser/environment.js'
import { readBrowserPreferences, resolveBrowserPreferencesFile, writeBrowserPreferences } from '../src/infrastructure/browser/preferences.js'
import { buildWildcardXauthorityBuffer, parseXvfbDisplayFdOutput } from '../src/infrastructure/browser/process.js'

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
  it('parses valid DevToolsActivePort content and rejects malformed ports or paths', () => {
    expect(parseDevToolsActivePort('54321\n/devtools/browser/abc_123-XYZ\n')).toEqual({
      port: 54321,
      wsPath: '/devtools/browser/abc_123-XYZ',
    })
    expect(parseDevToolsActivePort('0\n/devtools/browser/abc')).toBeNull()
    expect(parseDevToolsActivePort('70000\n/devtools/browser/abc')).toBeNull()
    expect(parseDevToolsActivePort('9222\n/devtools/page/abc')).toBeNull()
    expect(parseDevToolsActivePort('9222\n')).toBeNull()
  })

  it('probes regular DevToolsActivePort files, verifies port reachability, reports permission denial and rejects symlinks', async () => {
    const dir = makeTempDir()
    writeFileSync(path.join(dir, 'DevToolsActivePort'), '51234\n/devtools/browser/edge-live\n', { mode: 0o600 })
    await expect(probeDevToolsActivePort(dir, 'edge', async port => port === 51234)).resolves.toEqual({
      status: 'ready',
      endpoint: { product: 'edge', port: 51234, wsPath: '/devtools/browser/edge-live' },
    })
    await expect(probeDevToolsActivePort(dir, 'edge', async () => false)).resolves.toEqual({ status: 'not-enabled' })

    const linkDir = makeTempDir()
    symlinkSync(path.join(dir, 'DevToolsActivePort'), path.join(linkDir, 'DevToolsActivePort'))
    await expect(probeDevToolsActivePort(linkDir, 'edge', async () => true)).resolves.toEqual({ status: 'not-enabled' })

    expect(parseSingletonLockPid('Javed-Mac.local-995')).toBe(995)
    expect(parseSingletonLockPid('invalid')).toBeNull()

    const blockedDir = makeTempDir()
    writeFileSync(path.join(blockedDir, 'DevToolsActivePort'), '51234\n/devtools/browser/edge-live\n', { mode: 0o000 })
    try {
      await expect(probeDevToolsActivePort(blockedDir, 'edge', async () => true)).resolves.toEqual({ status: 'permission-denied' })
    } finally {
      chmodSync(path.join(blockedDir, 'DevToolsActivePort'), 0o600)
    }
  })

  it('sorts system default browser first and resolves attach vs managed readiness cleanly', () => {
    const chrome = {
      executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      view: {
        id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '158.0.8127.108',
        isSystemDefault: false, attachReady: false, managedReady: true,
      },
    }
    const edge = {
      executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      attachEndpoint: { product: 'edge' as const, port: 61234, wsPath: '/devtools/browser/edge-1' },
      view: {
        id: 'edge', product: 'edge' as const, name: 'Microsoft Edge', version: '158.0.4370.61',
        isSystemDefault: true, attachReady: true, managedReady: true,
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

    // 默认优先选择系统默认浏览器 Edge 的零复制直连模式。
    const defaultAttach = resolveBrowserSelection(discovery, { mode: 'attach' })
    expect(defaultAttach.selection).toEqual({ browserId: 'edge', mode: 'attach' })
    expect(defaultAttach.target).toMatchObject({ mode: 'attach', endpoint: edge.attachEndpoint })
    expect(defaultAttach.environment.issues).toEqual([])

    // 显式选择 Chrome 的 attach 模式但未开启远程调试时，报告 remote-debugging-not-enabled。
    const chromeAttach = resolveBrowserSelection(discovery, { browserId: 'chrome', mode: 'attach' })
    expect(chromeAttach.selection).toEqual({ browserId: 'chrome', mode: 'attach' })
    expect(chromeAttach.target).toBeUndefined()
    expect(chromeAttach.environment.issues).toEqual(['remote-debugging-not-enabled'])

    // 显式选择 Chrome 的 managed 模式可立即就绪。
    const chromeManaged = resolveBrowserSelection(discovery, { browserId: 'chrome', mode: 'managed' })
    expect(chromeManaged.selection).toEqual({ browserId: 'chrome', mode: 'managed' })
    expect(chromeManaged.target).toMatchObject({ mode: 'managed', product: 'chrome', executable: chrome.executable })

    // 操作系统拒绝读取 DevToolsActivePort 时明确上报权限诊断而非未开启调试。
    const deniedDiscovery: BrowserDiscovery = {
      ...discovery,
      candidates: [{ ...chrome, view: { ...chrome.view, attachIssue: 'permission-denied' } }],
    }
    const denied = resolveBrowserSelection(deniedDiscovery, { browserId: 'chrome', mode: 'attach' })
    expect(denied.environment.issues).toEqual(['remote-debugging-permission-denied'])
  })

  it('persists and reloads browser preferences atomically without failing on missing or corrupt files', () => {
    const dir = makeTempDir()
    const file = resolveBrowserPreferencesFile(dir)
    expect(readBrowserPreferences(file)).toBeNull()
    writeBrowserPreferences(file, { version: 1, browserId: 'edge', mode: 'attach' })
    expect(readBrowserPreferences(file)).toEqual({ version: 1, browserId: 'edge', mode: 'attach' })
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
})

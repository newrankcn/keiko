import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  installManagedBrowserArchive,
  installStandardChrome,
  readInstalledManagedBrowser,
  readStandardBrowserRecord,
  uninstallManagedBrowserFiles,
  uninstallStandardBrowser,
} from '../src/infrastructure/browser/installer.js'
import type { BrowserInstallProgressEvent } from '../src/infrastructure/browser/installer.js'
import { resolveManagedBrowserCatalogTarget } from '../src/infrastructure/browser/catalog.js'
import type { ManagedBrowserArtifact } from '../src/infrastructure/browser/catalog.js'

const tempDirs: string[] = []
const servers: http.Server[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-browser-installer-'))
  fs.chmodSync(dir, 0o700)
  tempDirs.push(dir)
  return dir
}

/** 用最小 ar 成员模拟 DEB，包含包外系统文件和带特殊权限的沙箱助手。 */
function buildChromeDeb(root: string): Buffer {
  const app = path.join(root, 'opt/google/chrome')
  fs.mkdirSync(app, { recursive: true })
  fs.writeFileSync(path.join(app, 'chrome'), 'test-browser', { mode: 0o755 })
  fs.writeFileSync(path.join(app, 'chrome-sandbox'), 'test-sandbox')
  fs.chmodSync(path.join(app, 'chrome-sandbox'), 0o4755)
  fs.mkdirSync(path.join(root, 'etc'))
  fs.symlinkSync('/opt/google/chrome/google-chrome', path.join(root, 'etc/google-chrome'))
  const data = execFileSync('/usr/bin/tar', ['-cJf', '-', '-C', root, './opt/google/chrome', './etc'])
  const member = (name: string, bytes: Buffer) => Buffer.concat([
    Buffer.from(name.padEnd(16) + ' '.repeat(32) + String(bytes.length).padEnd(10) + '`\n'),
    bytes, Buffer.alloc(bytes.length % 2, 10),
  ])
  return Buffer.concat([
    Buffer.from('!<arch>\n'), member('debian-binary', Buffer.from('2.0\n')),
    member('control.tar.xz', Buffer.from('ignored')), member('data.tar.xz', data),
  ])
}

function buildSingleFileZip(entryName: string, content: string): Buffer {
  const nameBytes = Buffer.from(entryName, 'utf8')
  const raw = Buffer.from(content, 'utf8')
  const compressed = deflateRawSync(raw)
  const crc = crc32(raw) >>> 0
  const unixMode = 0o100755

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(raw.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE((3 << 8) | 20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(raw.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt32LE((unixMode << 16) >>> 0, 38)
  central.writeUInt32LE(0, 42)

  const localOffset = local.length + nameBytes.length + compressed.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length + nameBytes.length, 12)
  eocd.writeUInt32LE(localOffset, 16)

  return Buffer.concat([local, nameBytes, compressed, central, nameBytes, eocd])
}

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Managed browser archive installer', () => {
  it.skipIf(process.platform === 'win32')('keeps only the Chrome tree from a verified DEB and preserves it after malformed input', async () => {
    const root = makeTempDir()
    const installPath = path.join(root, 'browser', 'installed')
    const catalog = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const install = (bytes: Buffer) => installManagedBrowserArchive({
      installPath,
      artifact: { ...catalog, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
      url: 'https://example.com/chrome.deb',
      fetchImpl: async () => new Response(new Uint8Array(bytes)),
    })
    const bytes = buildChromeDeb(root)
    await install(bytes)
    const current = readInstalledManagedBrowser(installPath)!
    expect(fs.readFileSync(current.executable, 'utf8')).toBe('test-browser')
    const sandbox = path.join(path.dirname(current.executable), 'chrome-sandbox')
    expect(fs.statSync(sandbox).mode & 0o7777).toBe(0o755)
    expect(fs.readdirSync(path.join(installPath, 'chrome', catalog.version))).toEqual(['opt'])
    await expect(install(bytes.subarray(0, -10))).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })
    expect(readInstalledManagedBrowser(installPath)).toEqual(current)
    expect(fs.readdirSync(installPath).some(name => name.startsWith('.staging-'))).toBe(false)
  })

  it('只向 Linux x64 主机提供托管浏览器安装包', () => {
    expect(resolveManagedBrowserCatalogTarget('linux', 'x64')?.platform).toBe('linux64')
    expect(resolveManagedBrowserCatalogTarget('linux', 'arm64')).toBeNull()
    expect(resolveManagedBrowserCatalogTarget('darwin', 'arm64')).toBeNull()
    expect(resolveManagedBrowserCatalogTarget('darwin', 'x64')).toBeNull()
    expect(resolveManagedBrowserCatalogTarget('win32', 'x64')).toBeNull()
  })

  it('downloads, verifies SHA-256, extracts atomically and uninstalls cleanly while keeping profile untouched', async () => {
    const root = makeTempDir()
    const installPath = path.join(root, 'browser', 'installed')
    const profilePath = path.join(root, 'browser', 'profile')
    fs.mkdirSync(profilePath, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(profilePath, 'Cookies'), 'keep-me', 'utf8')

    const zipBytes = buildSingleFileZip('chrome-linux64/chrome', '#!/bin/sh\necho "Google Chrome for Testing 159.0.8154.59"\n')
    const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex')
    const artifact: ManagedBrowserArtifact = {
      version: '159.0.8154.59',
      platform: 'linux64',
      archiveName: 'chrome-linux64.zip',
      relativeExecutable: 'chrome-linux64/chrome',
      size: zipBytes.length,
      sha256,
    }
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(zipBytes.length) })
      res.end(zipBytes)
    })

    const phases: BrowserInstallProgressEvent['status'][] = []
    const record = await installManagedBrowserArchive({
      installPath,
      artifact,
      url: `${baseUrl}/chrome-linux64.zip`,
      onProgress: event => { phases.push(event.status) },
    })

    expect(record).toMatchObject({
      version: 1,
      product: 'chrome',
      browserVersion: '159.0.8154.59',
      platform: 'linux64',
      sha256,
    })
    expect(phases).toContain('downloading')
    expect(phases).toContain('verifying')
    expect(phases).toContain('extracting')

    const installed = readInstalledManagedBrowser(installPath)
    expect(installed?.record.browserVersion).toBe('159.0.8154.59')
    expect(installed?.executable.endsWith(path.join('159.0.8154.59', 'chrome-linux64', 'chrome'))).toBe(true)
    expect(fs.readdirSync(installPath).filter(name => name.startsWith('.staging-'))).toEqual([])

    uninstallManagedBrowserFiles(installPath)
    expect(readInstalledManagedBrowser(installPath)).toBeNull()
    expect(fs.readFileSync(path.join(profilePath, 'Cookies'), 'utf8')).toBe('keep-me')
  })

  it('rejects SHA-256 mismatch and cleans up staging directory without removing previous version', async () => {
    const root = makeTempDir()
    const installPath = path.join(root, 'browser', 'installed')
    const goodZip = buildSingleFileZip('chrome-linux64/chrome', '#!/bin/sh\necho good\n')
    const goodSha = crypto.createHash('sha256').update(goodZip).digest('hex')
    const badZip = buildSingleFileZip('chrome-linux64/chrome', '#!/bin/sh\necho evil\n')

    let serveGood = true
    const baseUrl = await startServer((_req, res) => {
      const payload = serveGood ? goodZip : badZip
      res.writeHead(200, { 'Content-Length': String(payload.length) })
      res.end(payload)
    })

    await installManagedBrowserArchive({
      installPath,
      artifact: {
        version: '158.0.0.1',
        platform: 'linux64',
        archiveName: 'chrome-linux64.zip',
        relativeExecutable: 'chrome-linux64/chrome',
        size: goodZip.length,
        sha256: goodSha,
      },
      url: `${baseUrl}/chrome-linux64.zip`,
    })

    serveGood = false
    await expect(installManagedBrowserArchive({
      installPath,
      artifact: {
        version: '159.0.8154.59',
        platform: 'linux64',
        archiveName: 'chrome-linux64.zip',
        relativeExecutable: 'chrome-linux64/chrome',
        size: badZip.length,
        sha256: '0'.repeat(64),
      },
      url: `${baseUrl}/chrome-linux64.zip`,
    })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })

    expect(readInstalledManagedBrowser(installPath)?.record.browserVersion).toBe('158.0.0.1')
    expect(fs.readdirSync(installPath).filter(name => name.startsWith('.staging-'))).toEqual([])
  })

  it('aborts in-flight download cleanly and cleans up staging files', async () => {
    const root = makeTempDir()
    const installPath = path.join(root, 'browser', 'installed')
    const controller = new AbortController()
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '1048576' })
      res.write(Buffer.alloc(1024, 0x61))
      // 保持挂起等待客户端取消。
    })

    const promise = installManagedBrowserArchive({
      installPath,
      artifact: {
        version: '159.0.8154.59',
        platform: 'linux64',
        archiveName: 'chrome-linux64.zip',
        relativeExecutable: 'chrome-linux64/chrome',
        size: 1048576,
        sha256: 'a'.repeat(64),
      },
      url: `${baseUrl}/chrome-linux64.zip`,
      signal: controller.signal,
    })

    setTimeout(() => controller.abort(), 50)
    await expect(promise).rejects.toThrow()
    expect(readInstalledManagedBrowser(installPath)).toBeNull()
    expect(fs.readdirSync(installPath).filter(name => name.startsWith('.staging-'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('installs verified Chrome DEB via standard APT, records standard.json, cleans legacy files and removes package on uninstall', async () => {
    const root = makeTempDir()
    const installPath = path.join(root, 'browser', 'installed')
    const cachePath = path.join(root, 'cache')
    const catalog = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const debBytes = Buffer.from('verified-chrome-deb-payload')
    const artifact = {
      ...catalog,
      size: debBytes.length,
      sha256: crypto.createHash('sha256').update(debBytes).digest('hex'),
    }
    const installer = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      installPath: '/usr/bin/install',
      mvPath: '/usr/bin/mv',
      rmPath: '/usr/bin/rm',
      envPath: '/usr/bin/env',
    }
    // 预置旧版私有目录残留，确认标准安装后自动清理。
    fs.mkdirSync(path.join(installPath, 'chrome', '159.0.8154.58'), { recursive: true, mode: 0o700 })
    fs.chmodSync(path.dirname(installPath), 0o700)
    fs.chmodSync(installPath, 0o700)
    fs.writeFileSync(path.join(installPath, 'current.json'), '{"legacy":true}', { mode: 0o600 })

    const calls: Array<{ file: string; args: readonly string[] }> = []
    const phases: string[] = []
    const record = await installStandardChrome({
      installPath,
      artifact,
      installer,
      url: 'https://niop-github-obj.newrank.cn/keiko/mirror/chrome/' + artifact.archiveName,
      fetchImpl: async () => new Response(new Uint8Array(debBytes)),
      onProgress: event => phases.push(event.status),
      runCommand: async (file, args) => {
        calls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })

    expect(record.chrome?.browserVersion).toBe(artifact.version)
    expect(readStandardBrowserRecord(installPath)?.chrome?.sha256).toBe(artifact.sha256)
    expect(phases).toContain('installing')
    expect(fs.existsSync(path.join(installPath, 'chrome'))).toBe(false)
    expect(fs.existsSync(path.join(installPath, 'current.json'))).toBe(false)
    expect(calls.some(c => c.args.includes('install') && c.args.includes('--allow-downgrades'))).toBe(true)

    calls.length = 0
    await uninstallStandardBrowser({
      installPath,
      cachePath,
      installer,
      runCommand: async (file, args) => {
        calls.push({ file, args })
        return { code: 0, signal: null, output: '' }
      },
    })
    expect(readStandardBrowserRecord(installPath)).toBeNull()
    expect(calls.some(c => c.args.includes('remove') && c.args.includes('google-chrome-stable'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('logs diagnostic errors when standard Chrome download or verification fails', async () => {
    const root = makeTempDir()
    const installPath = path.join(root, 'browser', 'installed')
    const catalog = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const debBytes = Buffer.from('verified-chrome-deb-payload')
    const artifact = {
      ...catalog,
      size: debBytes.length,
      sha256: crypto.createHash('sha256').update(debBytes).digest('hex'),
    }
    const installer = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      installPath: '/usr/bin/install',
      mvPath: '/usr/bin/mv',
      rmPath: '/usr/bin/rm',
      envPath: '/usr/bin/env',
    }
    const entries: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
    const logger = {
      log: (level: 'debug' | 'info' | 'warn' | 'error', component: string, message: string, extra?: unknown) => {
        entries.push({ level, component, message, extra })
      },
    }

    await expect(installStandardChrome({
      installPath,
      artifact,
      installer,
      logger,
      url: 'https://mirror.example/chrome/' + artifact.archiveName,
      fetchImpl: async () => new Response('not found', { status: 404 }),
    })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })
    expect(entries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器安装包下载响应异常',
      extra: expect.objectContaining({ status: 404 }),
    }))

    entries.length = 0
    await expect(installStandardChrome({
      installPath,
      artifact,
      installer,
      logger,
      url: 'https://mirror.example/chrome/' + artifact.archiveName,
      fetchImpl: async () => new Response('corrupted-chrome-deb-payloa'),
    })).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED' })
    expect(entries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器安装包完整性校验失败',
      extra: expect.objectContaining({ expectedSha256: artifact.sha256 }),
    }))
  })
})

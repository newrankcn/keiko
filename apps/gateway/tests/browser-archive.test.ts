import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { extractBrowserZip } from '../src/infrastructure/browser/archive.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-browser-archive-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

interface TestZipEntry {
  readonly name: string
  readonly content?: Buffer | string
  readonly method?: 0 | 8
  readonly unixMode?: number
  readonly corruptCrc?: boolean
}

/** 构造确定性的标准 ZIP 归档字节流，支持目录、普通文件、可执行位与 Unix 符号链接。 */
function buildTestZip(entries: readonly TestZipEntry[]): Buffer {
  const localChunks: Buffer[] = []
  const centralChunks: Buffer[] = []
  let localOffset = 0

  for (const item of entries) {
    const nameBytes = Buffer.from(item.name, 'utf8')
    const raw = item.content === undefined
      ? Buffer.alloc(0)
      : typeof item.content === 'string'
        ? Buffer.from(item.content, 'utf8')
        : item.content
    const method = item.method ?? 8
    const compressed = method === 0 ? raw : deflateRawSync(raw)
    const crc = ((crc32(raw) >>> 0) ^ (item.corruptCrc ? 0x1 : 0)) >>> 0
    const unixMode = item.unixMode ?? (item.name.endsWith('/') ? 0o040755 : 0o100644)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    localChunks.push(local, nameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE((unixMode << 16) >>> 0, 38)
    central.writeUInt32LE(localOffset, 42)
    centralChunks.push(central, nameBytes)

    localOffset += local.length + nameBytes.length + compressed.length
  }

  const centralBuffer = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(localOffset, 16)

  return Buffer.concat([...localChunks, centralBuffer, eocd])
}

describe('extractBrowserZip', () => {
  it('extracts store/deflate files, restores executable bits and creates in-root relative symlinks', async () => {
    const root = makeTempDir()
    const zipPath = path.join(root, 'chrome.zip')
    const outDir = path.join(root, 'out')
    fs.writeFileSync(zipPath, buildTestZip([
      { name: 'chrome-linux64/', unixMode: 0o040755, method: 0 },
      { name: 'chrome-linux64/chrome', content: '#!/bin/sh\necho chrome\n', method: 8, unixMode: 0o100755 },
      { name: 'chrome-linux64/version.txt', content: '159.0.8154.59', method: 0, unixMode: 0o100644 },
      { name: 'chrome-linux64/Versions/A/lib.txt', content: 'framework-lib', method: 8, unixMode: 0o100644 },
      { name: 'chrome-linux64/Versions/Current', content: 'A', method: 0, unixMode: 0o120777 },
    ]))

    await extractBrowserZip(zipPath, outDir)

    const exePath = path.join(outDir, 'chrome-linux64', 'chrome')
    expect(fs.readFileSync(exePath, 'utf8')).toBe('#!/bin/sh\necho chrome\n')
    expect(fs.statSync(exePath).mode & 0o777).toBe(0o755)
    expect(fs.readFileSync(path.join(outDir, 'chrome-linux64', 'version.txt'), 'utf8')).toBe('159.0.8154.59')
    expect(fs.statSync(path.join(outDir, 'chrome-linux64', 'version.txt')).mode & 0o777).toBe(0o644)
    const linkPath = path.join(outDir, 'chrome-linux64', 'Versions', 'Current')
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(linkPath)).toBe('A')
    expect(fs.readFileSync(path.join(linkPath, 'lib.txt'), 'utf8')).toBe('framework-lib')
  })

  it('rejects path traversal entries, escaping symlinks, absolute symlinks, bad CRC and size limits', async () => {
    const root = makeTempDir()

    const traversalZip = path.join(root, 'traversal.zip')
    fs.writeFileSync(traversalZip, buildTestZip([
      { name: '../escape.txt', content: 'nope' },
    ]))
    await expect(extractBrowserZip(traversalZip, path.join(root, 'out-1'))).rejects.toMatchObject({
      code: 'BROWSER_INSTALL_FAILED',
    })

    const escapingSymlinkZip = path.join(root, 'symlink-escape.zip')
    fs.writeFileSync(escapingSymlinkZip, buildTestZip([
      { name: 'chrome/link', content: '../../../etc/passwd', method: 0, unixMode: 0o120777 },
    ]))
    await expect(extractBrowserZip(escapingSymlinkZip, path.join(root, 'out-2'))).rejects.toMatchObject({
      code: 'BROWSER_INSTALL_FAILED',
    })

    const absoluteSymlinkZip = path.join(root, 'symlink-abs.zip')
    fs.writeFileSync(absoluteSymlinkZip, buildTestZip([
      { name: 'chrome/link', content: '/etc/passwd', method: 0, unixMode: 0o120777 },
    ]))
    await expect(extractBrowserZip(absoluteSymlinkZip, path.join(root, 'out-3'))).rejects.toMatchObject({
      code: 'BROWSER_INSTALL_FAILED',
    })

    const corruptCrcZip = path.join(root, 'bad-crc.zip')
    fs.writeFileSync(corruptCrcZip, buildTestZip([
      { name: 'chrome/bin', content: 'corrupt-me', corruptCrc: true },
    ]))
    await expect(extractBrowserZip(corruptCrcZip, path.join(root, 'out-4'))).rejects.toMatchObject({
      code: 'BROWSER_INSTALL_FAILED',
    })

    const oversizeZip = path.join(root, 'oversize.zip')
    fs.writeFileSync(oversizeZip, buildTestZip([
      { name: 'chrome/large.bin', content: Buffer.alloc(1024, 0x41) },
    ]))
    await expect(extractBrowserZip(oversizeZip, path.join(root, 'out-5'), { maxBytes: 512 })).rejects.toMatchObject({
      code: 'BROWSER_INSTALL_FAILED',
    })
  })
})

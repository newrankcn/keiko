import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stageOssReleaseAssets } from '../../../scripts/release/stage-oss.mjs'

const tempDirs: string[] = []
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const DIGEST_C = 'c'.repeat(64)
const DIGEST_D = 'd'.repeat(64)
const DIGEST_E = 'e'.repeat(64)

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-oss-stage-test-'))
  tempDirs.push(dir)
  return dir
}

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Aliyun OSS release staging', () => {
  it('stages verified immutable artifacts, merged channels, and newrankcn-default installers', () => {
    const workspace = createTempDir()
    const releaseDir = path.join(workspace, 'release')
    const outputDir = path.join(workspace, 'out')
    const mergeChannelsDir = path.join(workspace, 'existing-oss-channels')
    const version = '0.2.14'
    const target = 'linux-x64'
    const archiveName = `keiko-${version}-${target}.tar.gz`
    const archiveBytes = Buffer.from('synthetic-oss-service-bundle-payload')
    const archiveDigest = sha256(archiveBytes)

    const targetVersionDir = path.join(releaseDir, target, version)
    fs.mkdirSync(targetVersionDir, { recursive: true })
    fs.writeFileSync(path.join(targetVersionDir, archiveName), archiveBytes)

    const versionManifest = {
      schemaVersion: 2,
      target,
      version,
      service: {
        schemaVersion: 1,
        kind: 'service',
        serviceVersion: version,
        target,
        sourceSha256: DIGEST_A,
        businessSha256: DIGEST_B,
        dependencySnapshotSha256: DIGEST_C,
        controlProtocol: { minimum: 1, maximum: 1 },
        node: { version: '24.21.0', archiveSha256: DIGEST_D },
        ripgrep: { version: '15.1.0', archiveSha256: DIGEST_E },
        artifacts: [
          {
            path: `${target}/${version}/${archiveName}`,
            size: archiveBytes.length,
            sha256: archiveDigest,
            purpose: ['install', 'update'],
          },
        ],
        signing: { status: 'unsigned' },
        licenses: 'Apache-2.0',
      },
    }
    const manifestBytes = Buffer.from(JSON.stringify(versionManifest, null, 2) + '\n')
    const manifestDigest = sha256(manifestBytes)
    fs.writeFileSync(path.join(targetVersionDir, 'manifest.json'), manifestBytes)
    fs.writeFileSync(
      path.join(targetVersionDir, 'SHA256SUMS'),
      `${archiveDigest}  ${archiveName}\n${manifestDigest}  manifest.json\n`,
    )

    const localChannelsDir = path.join(releaseDir, target, 'channels')
    fs.mkdirSync(localChannelsDir, { recursive: true })
    fs.writeFileSync(
      path.join(localChannelsDir, 'stable.json'),
      JSON.stringify({
        schemaVersion: 2,
        channel: 'stable',
        target,
        service: {
          serviceVersion: version,
          manifest: {
            path: `${target}/${version}/manifest.json`,
            sha256: manifestDigest,
          },
        },
      }),
    )

    // 模拟远端 OSS 已存在的另一平台渠道指针，验证合并后得以保留。
    const remoteDarwinChannels = path.join(mergeChannelsDir, 'darwin-arm64', 'channels')
    fs.mkdirSync(remoteDarwinChannels, { recursive: true })
    fs.writeFileSync(
      path.join(remoteDarwinChannels, 'beta.json'),
      JSON.stringify({
        schemaVersion: 2,
        channel: 'beta',
        target: 'darwin-arm64',
        service: {
          serviceVersion: '0.2.13-beta.1',
          manifest: {
            path: 'darwin-arm64/0.2.13-beta.1/manifest.json',
            sha256: DIGEST_A,
          },
        },
      }),
    )

    const summary = stageOssReleaseAssets({
      version,
      releaseDir,
      outputDir,
      mergeChannelsDir,
    })

    expect(summary.targets).toEqual([target])
    expect(summary.immutableFiles).toEqual([
      `${target}/${version}/${archiveName}`,
      `${target}/${version}/manifest.json`,
      `${target}/${version}/SHA256SUMS`,
    ])
    expect(summary.channelFiles).toEqual([
      'darwin-arm64/channels/beta.json',
      `${target}/channels/stable.json`,
      'install.sh',
      'install.ps1',
    ])

    // 不可变产物内容与清单字节完全一致。
    const stagedManifest = fs.readFileSync(path.join(outputDir, 'immutable', target, version, 'manifest.json'))
    expect(sha256(stagedManifest)).toBe(manifestDigest)
    expect(fs.readFileSync(path.join(outputDir, 'immutable', target, version, archiveName))).toEqual(archiveBytes)

    // 安装脚本仅输出至 channels/（配合 no-cache 策略）且默认源切换为 newrankcn，不进入 immutable/。
    expect(fs.existsSync(path.join(outputDir, 'immutable', 'install.sh'))).toBe(false)
    expect(fs.existsSync(path.join(outputDir, 'immutable', 'install.ps1'))).toBe(false)
    const stagedSh = fs.readFileSync(path.join(outputDir, 'channels', 'install.sh'), 'utf8')
    const stagedPs1Bytes = fs.readFileSync(path.join(outputDir, 'channels', 'install.ps1'))
    const stagedPs1 = stagedPs1Bytes.toString('utf8')
    expect(stagedSh).toContain('keiko_default_source=newrankcn')
    expect(stagedSh).not.toContain('keiko_default_source=github')
    expect(stagedPs1).toContain("$script:KeikoDefaultSource = 'newrankcn'")
    expect(stagedPs1).not.toContain("$script:KeikoDefaultSource = 'github'")
    // Windows PowerShell 5.1 irm | iex 不能含 UTF-8 BOM，本地 -File 在 GBK 代码页下需纯 ASCII。
    expect(Array.from(stagedPs1Bytes.subarray(0, 3))).not.toEqual([0xef, 0xbb, 0xbf])
    expect(stagedPs1Bytes.every((byte) => byte <= 0x7f)).toBe(true)
  })

  it('rejects PowerShell installer containing a UTF-8 BOM', () => {
    const workspace = createTempDir()
    const releaseDir = path.join(workspace, 'release')
    const outputDir = path.join(workspace, 'out')
    const version = '0.2.14'
    const target = 'linux-x64'
    const archiveName = `keiko-${version}-${target}.tar.gz`
    const archiveBytes = Buffer.from('synthetic-oss-service-bundle-payload')
    const archiveDigest = sha256(archiveBytes)

    const targetVersionDir = path.join(releaseDir, target, version)
    fs.mkdirSync(targetVersionDir, { recursive: true })
    fs.writeFileSync(path.join(targetVersionDir, archiveName), archiveBytes)
    fs.writeFileSync(
      path.join(targetVersionDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 2,
        target,
        version,
        service: {
          schemaVersion: 1,
          kind: 'service',
          serviceVersion: version,
          target,
          sourceSha256: DIGEST_A,
          businessSha256: DIGEST_B,
          dependencySnapshotSha256: DIGEST_C,
          controlProtocol: { minimum: 1, maximum: 1 },
          node: { version: '24.21.0', archiveSha256: DIGEST_D },
          ripgrep: { version: '15.1.0', archiveSha256: DIGEST_E },
          artifacts: [
            {
              path: `${target}/${version}/${archiveName}`,
              size: archiveBytes.length,
              sha256: archiveDigest,
              purpose: ['install', 'update'],
            },
          ],
          signing: { status: 'unsigned' },
          licenses: 'Apache-2.0',
        },
      }),
    )
    fs.writeFileSync(
      path.join(releaseDir, 'install.ps1'),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("#requires -Version 5.1\n$script:KeikoDefaultSource = 'github'\n", 'utf8'),
      ]),
    )

    expect(() => stageOssReleaseAssets({ version, releaseDir, outputDir })).toThrow(/UTF-8 BOM/)
  })

  it('rejects tampered artifacts whose digest does not match manifest.json', () => {
    const workspace = createTempDir()
    const releaseDir = path.join(workspace, 'release')
    const outputDir = path.join(workspace, 'out')
    const version = '0.2.14'
    const target = 'linux-x64'
    const archiveName = `keiko-${version}-${target}.tar.gz`
    const targetVersionDir = path.join(releaseDir, target, version)
    fs.mkdirSync(targetVersionDir, { recursive: true })
    fs.writeFileSync(path.join(targetVersionDir, archiveName), Buffer.from('corrupted-bytes'))

    const manifest = {
      schemaVersion: 2,
      target,
      version,
      service: {
        schemaVersion: 1,
        kind: 'service',
        serviceVersion: version,
        target,
        sourceSha256: DIGEST_A,
        businessSha256: DIGEST_B,
        dependencySnapshotSha256: DIGEST_C,
        controlProtocol: { minimum: 1, maximum: 1 },
        node: { version: '24.21.0', archiveSha256: DIGEST_D },
        ripgrep: { version: '15.1.0', archiveSha256: DIGEST_E },
        artifacts: [
          {
            path: `${target}/${version}/${archiveName}`,
            size: 15,
            sha256: DIGEST_A,
            purpose: ['install', 'update'],
          },
        ],
        signing: { status: 'unsigned' },
        licenses: 'Apache-2.0',
      },
    }
    fs.writeFileSync(path.join(targetVersionDir, 'manifest.json'), JSON.stringify(manifest))

    expect(() => stageOssReleaseAssets({ version, releaseDir, outputDir })).toThrow(/摘要与清单不符/)
  })
})

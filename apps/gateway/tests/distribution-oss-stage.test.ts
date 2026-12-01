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
  it('stages verified immutable artifacts and merged channels while excluding install scripts', () => {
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

    // 即使 release/ 根下存在安装脚本，整理阶段也必须排除它们（脚本仅留 GitHub Releases）。
    fs.writeFileSync(path.join(releaseDir, 'install.sh'), '#!/usr/bin/env bash\n')
    fs.writeFileSync(path.join(releaseDir, 'install.ps1'), '# installer\n')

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
    ])

    // 不可变产物内容与清单字节完全一致。
    const stagedManifest = fs.readFileSync(path.join(outputDir, 'immutable', target, version, 'manifest.json'))
    expect(sha256(stagedManifest)).toBe(manifestDigest)
    expect(fs.readFileSync(path.join(outputDir, 'immutable', target, version, archiveName))).toEqual(archiveBytes)

    // 安装脚本绝不能进入 OSS 输出目录。
    expect(fs.existsSync(path.join(outputDir, 'immutable', 'install.sh'))).toBe(false)
    expect(fs.existsSync(path.join(outputDir, 'immutable', 'install.ps1'))).toBe(false)
    expect(fs.existsSync(path.join(outputDir, 'channels', 'install.sh'))).toBe(false)
    expect(fs.existsSync(path.join(outputDir, 'channels', 'install.ps1'))).toBe(false)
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

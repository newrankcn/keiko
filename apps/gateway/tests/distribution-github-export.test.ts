import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { exportGitHubReleaseAssets } from '../../../scripts/release/export-github.mjs'

const tempDirs: string[] = []
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const DIGEST_C = 'c'.repeat(64)
const DIGEST_D = 'd'.repeat(64)
const DIGEST_E = 'e'.repeat(64)

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-gh-export-test-'))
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

describe('GitHub Releases flat asset export', () => {
  it('flattens version manifests/artifacts byte-identically and merges existing channels', () => {
    const workspace = createTempDir()
    const releaseDir = path.join(workspace, 'release')
    const outputDir = path.join(workspace, 'out')
    const mergeChannelsDir = path.join(workspace, 'existing-channels')
    const version = '0.2.13'
    const target = 'linux-x64'
    const archiveName = `keiko-${version}-${target}.tar.gz`
    const archiveBytes = Buffer.from('synthetic-keiko-service-bundle-payload')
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
        node: { version: '24.18.0', archiveSha256: DIGEST_D },
        ripgrep: { version: '14.1.1', archiveSha256: DIGEST_E },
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

    // 模拟远端 channels Release 中已存在的另一平台 beta 渠道，确认导出时被保留。
    fs.mkdirSync(mergeChannelsDir, { recursive: true })
    fs.writeFileSync(
      path.join(mergeChannelsDir, 'channel-darwin-arm64-beta.json'),
      JSON.stringify({
        schemaVersion: 2,
        channel: 'beta',
        target: 'darwin-arm64',
        service: {
          serviceVersion: '0.2.12-beta.1',
          manifest: {
            path: 'darwin-arm64/0.2.12-beta.1/manifest.json',
            sha256: DIGEST_A,
          },
        },
      }),
    )

    const summary = exportGitHubReleaseAssets({
      version,
      releaseDir,
      outputDir,
      mergeChannelsDir,
    })

    expect(summary.tag).toBe('v0.2.13')
    expect(summary.channel).toBe('stable')
    expect(summary.prerelease).toBe(false)
    expect(summary.targets).toEqual(['linux-x64'])

    const exportedManifest = fs.readFileSync(path.join(outputDir, 'version', 'manifest-linux-x64.json'))
    expect(sha256(exportedManifest)).toBe(manifestDigest)
    expect(fs.existsSync(path.join(outputDir, 'version', archiveName))).toBe(true)
    expect(fs.existsSync(path.join(outputDir, 'version', 'SHA256SUMS-linux-x64'))).toBe(false)
    const unifiedSums = fs.readFileSync(path.join(outputDir, 'version', 'SHA256SUMS'), 'utf8')
    expect(unifiedSums).toBe(
      `${archiveDigest}  ${archiveName}\n${manifestDigest}  manifest-linux-x64.json\n`,
    )

    expect(fs.existsSync(path.join(outputDir, 'channels', 'channel-linux-x64-stable.json'))).toBe(true)
    expect(fs.existsSync(path.join(outputDir, 'channels', 'channel-darwin-arm64-beta.json'))).toBe(true)
    expect(fs.existsSync(path.join(outputDir, 'channels', 'install.sh'))).toBe(true)
    const exportedPs1 = fs.readFileSync(path.join(outputDir, 'channels', 'install.ps1'))
    expect(Array.from(exportedPs1.subarray(0, 3))).not.toEqual([0xef, 0xbb, 0xbf])
    expect(exportedPs1.every((byte) => byte <= 0x7f)).toBe(true)
  })
})

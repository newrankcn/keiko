import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KEIKO_DISTRIBUTION_SOURCE,
  identifyKeikoDistributionSource,
  isGitHubReleasesDistributionSource,
  isKeikoDistributionSourceId,
  KEIKO_DISTRIBUTION_SOURCE_IDS,
  KEIKO_DISTRIBUTION_SOURCES,
  resolveGitHubReleasesAsset,
  resolveKeikoDistributionSource,
  resolveKeikoDistributionUrl,
} from '../src/gateway/distribution.js'

describe('@keiko/protocol GitHub Releases distribution resolver', () => {
  it('defaults to the public GitHub Releases root', () => {
    expect(DEFAULT_KEIKO_DISTRIBUTION_SOURCE).toBe('https://github.com/newrankcn/keiko/releases/')
    expect(isGitHubReleasesDistributionSource(DEFAULT_KEIKO_DISTRIBUTION_SOURCE)).toBe(true)
    expect(isGitHubReleasesDistributionSource('https://github.com/newrankcn/keiko/releases')).toBe(true)
  })

  it('rejects non-GitHub-Releases or unsafe URLs in source detection', () => {
    expect(isGitHubReleasesDistributionSource('https://mirror.example.com/keiko/release/')).toBe(false)
    expect(isGitHubReleasesDistributionSource('http://github.com/newrankcn/keiko/releases/')).toBe(false)
    expect(isGitHubReleasesDistributionSource('https://user:pass@github.com/newrankcn/keiko/releases/')).toBe(false)
    expect(isGitHubReleasesDistributionSource('https://github.com/newrankcn/keiko/releases/download/')).toBe(false)
    expect(isGitHubReleasesDistributionSource('https://github.com/newrankcn/keiko/releases/?foo=bar')).toBe(false)
  })

  it('maps logical distribution paths to flat GitHub Releases download URLs', () => {
    const source = 'https://github.com/newrankcn/keiko/releases/'

    expect(resolveKeikoDistributionUrl(source, 'darwin-arm64/channels/stable.json')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/channels/channel-darwin-arm64-stable.json',
    )
    expect(resolveKeikoDistributionUrl(source, 'darwin-arm64/0.2.13/manifest.json')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/v0.2.13/manifest-darwin-arm64.json',
    )
    expect(resolveKeikoDistributionUrl(source, 'darwin-arm64/0.2.13/SHA256SUMS')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/v0.2.13/SHA256SUMS-darwin-arm64',
    )
    expect(resolveKeikoDistributionUrl(source, 'darwin-arm64/0.2.13/keiko-0.2.13-darwin-arm64.tar.gz')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/v0.2.13/keiko-0.2.13-darwin-arm64.tar.gz',
    )
    expect(resolveKeikoDistributionUrl(source, 'win32-x64/0.2.13-beta.1/Keiko-0.2.13-beta.1-win32-x64-setup.exe')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/v0.2.13-beta.1/Keiko-0.2.13-beta.1-win32-x64-setup.exe',
    )
    expect(resolveKeikoDistributionUrl(source, 'install.sh')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/channels/install.sh',
    )
    expect(resolveKeikoDistributionUrl(source, 'install.ps1')).toBe(
      'https://github.com/newrankcn/keiko/releases/download/channels/install.ps1',
    )
  })

  it('preserves nested directory layout for generic static HTTPS mirrors', () => {
    const mirror = 'https://mirror.example.com/keiko/release/'

    expect(resolveKeikoDistributionUrl(mirror, 'linux-x64/channels/beta.json')).toBe(
      'https://mirror.example.com/keiko/release/linux-x64/channels/beta.json',
    )
    expect(resolveKeikoDistributionUrl(mirror, 'linux-x64/0.2.13-beta.1/manifest.json')).toBe(
      'https://mirror.example.com/keiko/release/linux-x64/0.2.13-beta.1/manifest.json',
    )
    expect(resolveKeikoDistributionUrl(mirror, 'linux-x64/0.2.13-beta.1/keiko-0.2.13-beta.1-linux-x64.tar.gz')).toBe(
      'https://mirror.example.com/keiko/release/linux-x64/0.2.13-beta.1/keiko-0.2.13-beta.1-linux-x64.tar.gz',
    )
  })

  it('rejects unsupported paths, path traversal, and invalid sources', () => {
    expect(() => resolveGitHubReleasesAsset('../escape.json')).toThrow()
    expect(() => resolveGitHubReleasesAsset('freebsd-x64/0.2.13/manifest.json')).toThrow()
    expect(() => resolveGitHubReleasesAsset('linux-x64/0.2.13/nested/file.tar.gz')).toThrow()
    expect(() => resolveKeikoDistributionUrl('http://mirror.example.com/release/', 'install.sh')).toThrow()
    expect(() => resolveKeikoDistributionUrl('https://github.com/newrankcn/keiko/releases/', 'linux-x64/0.2.13/foo?bar=1')).toThrow()
  })

  it('resolves and identifies official preset distribution sources (github and newrankcn)', () => {
    expect(KEIKO_DISTRIBUTION_SOURCE_IDS).toEqual(['github', 'newrankcn'])
    expect(KEIKO_DISTRIBUTION_SOURCES).toEqual({
      github: 'https://github.com/newrankcn/keiko/releases/',
      newrankcn: 'https://niop-github-obj.newrank.cn/keiko/releases/',
    })

    expect(isKeikoDistributionSourceId('github')).toBe(true)
    expect(isKeikoDistributionSourceId('newrankcn')).toBe(true)
    expect(isKeikoDistributionSourceId('custom')).toBe(false)
    expect(isKeikoDistributionSourceId(null)).toBe(false)

    expect(resolveKeikoDistributionSource('github')).toBe('https://github.com/newrankcn/keiko/releases/')
    expect(resolveKeikoDistributionSource('newrankcn')).toBe('https://niop-github-obj.newrank.cn/keiko/releases/')
    expect(resolveKeikoDistributionSource('https://mirror.example.com/keiko/')).toBe('https://mirror.example.com/keiko/')

    expect(identifyKeikoDistributionSource('https://github.com/newrankcn/keiko/releases')).toBe('github')
    expect(identifyKeikoDistributionSource('https://github.com/newrankcn/keiko/releases/')).toBe('github')
    expect(identifyKeikoDistributionSource('https://niop-github-obj.newrank.cn/keiko/releases')).toBe('newrankcn')
    expect(identifyKeikoDistributionSource('https://niop-github-obj.newrank.cn/keiko/releases/')).toBe('newrankcn')
    expect(identifyKeikoDistributionSource('https://mirror.example.com/keiko/releases/')).toBeUndefined()
    expect(identifyKeikoDistributionSource('http://niop-github-obj.newrank.cn/keiko/releases/')).toBeUndefined()
    expect(identifyKeikoDistributionSource('not-a-url')).toBeUndefined()

    expect(resolveKeikoDistributionUrl(KEIKO_DISTRIBUTION_SOURCES.newrankcn, 'linux-x64/channels/stable.json')).toBe(
      'https://niop-github-obj.newrank.cn/keiko/releases/linux-x64/channels/stable.json',
    )
    expect(resolveKeikoDistributionUrl(KEIKO_DISTRIBUTION_SOURCES.newrankcn, 'linux-x64/0.2.14/manifest.json')).toBe(
      'https://niop-github-obj.newrank.cn/keiko/releases/linux-x64/0.2.14/manifest.json',
    )
    expect(resolveKeikoDistributionUrl(KEIKO_DISTRIBUTION_SOURCES.newrankcn, 'linux-x64/0.2.14/keiko-0.2.14-linux-x64.tar.gz')).toBe(
      'https://niop-github-obj.newrank.cn/keiko/releases/linux-x64/0.2.14/keiko-0.2.14-linux-x64.tar.gz',
    )
  })
})

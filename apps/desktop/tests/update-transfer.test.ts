import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  KEIKO_DESKTOP_APP_ID, keikoDesktopUpdateArtifactName, type KeikoDesktopUpdateManifest,
} from '@keiko/protocol/desktop-update'
import {
  assertVerifiedDesktopArtifact, desktopUpdateCache, downloadDesktopUpdate, fetchDesktopUpdateManifest,
} from '../src/main/update-transfer.js'

const version = '1.0.1'
const archive = 'update'
const digest = createHash('sha256').update(archive).digest('hex')
const artifact = { signingMode: 'unsigned', size: archive.length, installSize: 64, sha256: digest } as const
const manifest: KeikoDesktopUpdateManifest = {
  schemaVersion: 1,
  appId: KEIKO_DESKTOP_APP_ID,
  version,
  channel: 'stable',
  artifacts: {
    'darwin-arm64': { ...artifact, file: keikoDesktopUpdateArtifactName(version, 'darwin-arm64') },
    'win32-x64': { ...artifact, file: keikoDesktopUpdateArtifactName(version, 'win32-x64') },
  },
}

it('只交出签名与内置公钥匹配的清单，不把验签失败视为未发布', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const payload = Buffer.from(JSON.stringify(manifest))
  const signature = sign(null, payload, privateKey).toString('base64')
  const fetchManifest = (data: Buffer): typeof fetch => vi.fn(async () => new Response(JSON.stringify({
    payload: data.toString('base64'), signature,
  })))

  await expect(fetchDesktopUpdateManifest('github', 'stable', publicKey, fetchManifest(payload))).resolves.toEqual(manifest)
  const changed = Buffer.from(JSON.stringify({ ...manifest, version: '1.0.2' }))
  await expect(fetchDesktopUpdateManifest('github', 'stable', publicKey, fetchManifest(changed))).rejects.toThrow('签名无效')
  const otherKey = generateKeyPairSync('ed25519').publicKey
  await expect(fetchDesktopUpdateManifest('github', 'stable', otherKey, fetchManifest(payload))).rejects.toThrow('签名无效')
})

it('摘要不符时不保留待装文件，安装前也拒绝被改动的下载缓存', async () => {
  const userData = mkdtempSync(path.join(os.tmpdir(), 'keiko-test-update-'))
  const candidate = manifest.artifacts['win32-x64']
  const download = (body: string) => downloadDesktopUpdate('github', version, candidate, userData,
    vi.fn(async () => new Response(body)), vi.fn())
  try {
    await expect(download('damage')).rejects.toThrow('摘要校验失败')
    expect(readdirSync(desktopUpdateCache(userData))).toEqual([])
    const file = await download(archive)
    await expect(assertVerifiedDesktopArtifact(file, candidate)).resolves.toBeUndefined()
    writeFileSync(file, 'damage')
    await expect(assertVerifiedDesktopArtifact(file, candidate)).rejects.toThrow('摘要校验失败')
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

import { createCipheriv } from 'node:crypto'
import type { LookupAddress } from 'node:dns'
import { EventEmitter } from 'node:events'
import type { LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadWecomImage } from '../src/channels/wecom/wecom-image-download.js'

const network = vi.hoisted(() => ({ get: vi.fn(), lookup: vi.fn() }))
vi.mock('node:https', async (original) => ({ ...await original<typeof import('node:https')>(), get: network.get }))
vi.mock('node:dns', async (original) => ({ ...await original<typeof import('node:dns')>(), lookup: network.lookup }))

const source = { url: 'https://media.example.test/photo?ticket=temporary', aesKey: '0123456789abcdef0123456789abcdef' }
const timeout = () => new AbortController().signal

/** 模拟 HTTPS 响应和 socket 的 DNS 回调，不连接外部地址。 */
function serve(chunks: Buffer[], options: { status?: number; headers?: Record<string, string>; addresses?: LookupAddress[] } = {}) {
  const selected = vi.fn()
  network.lookup.mockImplementation((_host, _options, done: (error: null, records: LookupAddress[]) => void) =>
    done(null, options.addresses ?? [{ address: '8.8.8.8', family: 4 }]))
  network.get.mockImplementation((url: URL, request: { lookup: LookupFunction }, respond: (stream: Readable) => void) => {
    const client = new EventEmitter()
    queueMicrotask(() => request.lookup(url.hostname, { all: true }, (error, address) => {
      if (error) client.emit('error', error)
      else {
        selected(address)
        respond(Object.assign(Readable.from(chunks), { statusCode: options.status ?? 200, headers: options.headers ?? {} }))
      }
    }))
    return client
  })
  return selected
}

beforeEach(() => { network.get.mockReset(); network.lookup.mockReset() })

describe('企微已授权媒体读取边界', () => {
  it('只使用已复核的 DNS 结果，并按官方 SDK 正常解密测试媒体', async () => {
    const original = Buffer.from('test image bytes')
    const key = Buffer.from(source.aesKey, 'utf8')
    const padding = 32 - original.length % 32
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
    const encrypted = Buffer.concat([cipher.update(Buffer.concat([original, Buffer.alloc(padding, padding)])), cipher.final()])
    const selected = serve([encrypted.subarray(0, 16), encrypted.subarray(16)])
    for (const aesKey of [source.aesKey, key.toString('base64').replace(/=$/, '')]) {
      await expect(downloadWecomImage({ ...source, aesKey }, original.length, timeout())).resolves.toEqual(original)
    }
    expect(selected).toHaveBeenCalledWith([{ address: '8.8.8.8', family: 4 }])
    expect(network.get).toHaveBeenLastCalledWith(expect.objectContaining({ hostname: 'media.example.test' }),
      expect.objectContaining({ agent: false, rejectUnauthorized: true }), expect.any(Function))
    await expect(downloadWecomImage(source, original.length - 1, timeout())).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
  })

  it('不连接非 HTTPS 或非公网媒体目标，即使 DNS 同时返回公网地址', async () => {
    const selected = serve([], { addresses: [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] })
    await expect(downloadWecomImage({ ...source, url: 'http://media.example.test/photo' }, 10, timeout()))
      .rejects.toMatchObject({ code: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' })
    expect(network.get).not.toHaveBeenCalled()
    await expect(downloadWecomImage(source, 10, timeout())).rejects.toMatchObject({ code: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' })
    expect(selected).not.toHaveBeenCalled()
  })

  it('拒绝重定向、超限流和已取消的下载', async () => {
    serve([], { status: 302, headers: { location: 'https://other.example.test/redirect' } })
    await expect(downloadWecomImage(source, 10, timeout())).rejects.toMatchObject({ code: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' })
    expect(network.get).toHaveBeenCalledTimes(1)
    serve([Buffer.alloc(25), Buffer.alloc(25)])
    await expect(downloadWecomImage(source, 10, timeout())).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
    await expect(downloadWecomImage(source, 10, AbortSignal.abort())).rejects.toMatchObject({ code: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' })
    expect(network.get).toHaveBeenCalledTimes(2)
  })
})

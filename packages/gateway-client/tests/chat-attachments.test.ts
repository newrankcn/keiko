import { afterEach, expect, it, vi } from 'vitest'
import { KeikoGatewayClient } from '../src/index.js'

const client = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369', token: 'test' })
const attachmentIds = ['fil_', 'img_', 'fil_'].map((prefix) => prefix + crypto.randomUUID())
afterEach(() => vi.restoreAllMocks())

it('统一上传透传原始字节、文件名和幂等键；新旧限制、分页接口分别返回各自语义', async () => {
  const attachment = { id: attachmentIds[0], kind: 'file' }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ code: 0, msg: 'success',
    data: { attachment, limits: { maxCount: 4 }, attachmentLimits: { maxCount: 8 }, files: [attachment], nextCursor: attachment.id } }))
  const bytes = new Blob(['<xml/>'])
  expect(await client.uploadAttachment('s', bytes, '配置.xml', { idempotencyKey: 'stable' })).toEqual(attachment)
  const [url, init] = fetch.mock.calls[0]!
  expect(String(url)).toContain('/v1/sessions/s/attachments')
  expect(init?.body).toBe(bytes)
  const headers = new Headers(init?.headers)
  expect(headers.get('idempotency-key')).toBe('stable')
  expect(headers.get('x-keiko-file-name')).toBe(encodeURIComponent('配置.xml'))
  expect(headers.get('content-type')).toBe('application/octet-stream')
  await expect(client.uploadImage('s', bytes, 'x')).rejects.toThrow(/不是图片/)
  expect((await client.getImageLimits()).maxCount).toBe(4)
  expect((await client.getAttachmentLimits()).maxCount).toBe(8)
  expect(await client.listSessionFilePage('s', { limit: 2, cursor: attachment.id })).toEqual({ items: [attachment], nextCursor: attachment.id })
  expect(String(fetch.mock.calls.at(-1)![0])).toContain('/files?limit=2&cursor=' + attachment.id)
})

it('直发、排队和编辑保留同一清单，省略与显式清空有别', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ code: 0, msg: 'success', data: { run: {}, queue: {} } }))
  await client.startRun('s', '', 'a', attachmentIds)
  await client.submitSessionInput('s', { input: '/plan', attachmentIds }, 'b')
  await client.editRun('r', '改正文', 'c')
  await client.editRun('r', '改正文', 'd', [])
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { input: '', attachmentIds }, { input: '/plan', attachmentIds }, { input: '改正文' }, { input: '改正文', attachmentIds: [] },
  ])
})

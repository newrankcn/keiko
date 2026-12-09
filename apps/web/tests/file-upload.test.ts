import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayConnectionError, KeikoGatewayClient } from '@keiko/gateway-client'
import { FILE_MANAGER_UPLOAD_MAX_BYTES, getGatewayHttpError, type FileUploadInput, type FileUploadResult, type GatewayHttpErrorName } from '@keiko/protocol/gateway'
import { readFileUploadSelection, runFileUploadBatch } from '../src/features/file-manager/file-upload.js'

function files(count: number): File[] {
  return Array.from({ length: count }, (_, index) => new File(['a'], `${index + 1}.txt`))
}

function httpError(name: GatewayHttpErrorName, currentRevision?: string): GatewayConnectionError {
  const { code, status } = getGatewayHttpError(name)
  return new GatewayConnectionError('internal diagnostic', name, status, undefined, code, undefined, undefined, undefined, undefined, undefined, currentRevision)
}

function queue() {
  const controller = new AbortController()
  const upload = vi.fn(async (input: FileUploadInput, file: Blob, _signal?: AbortSignal): Promise<FileUploadResult> => {
    const relativePath = [input.directory, input.path].filter(Boolean).join('/')
    return { name: input.path.split('/').at(-1)!, relativePath, path: `${input.root}/${relativePath}`,
      kind: 'file', size: file.size, mtimeMs: 1, overwritten: input.expectedRevision !== null }
  })
  const onConflict = vi.fn(async (_item: unknown, _changed: boolean): Promise<'skip' | 'overwrite'> => 'skip')
  const onResult = vi.fn()
  const onProgress = vi.fn()
  const options = { destination: { root: '/second-root', directory: 'chosen' }, upload, signal: controller.signal, onConflict, onResult, onProgress }
  return { controller, options, upload, onConflict, onResult, onProgress }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('文件管理器上传批次', () => {
  it('文件和文件夹以 100 个文件为限，超限整批不发送，保留完整文件夹路径', async () => {
    for (const kind of ['files', 'folder'] as const) {
      const selected = files(101)
      for (const file of selected) Object.defineProperty(file, 'webkitRelativePath', { value: `相册/子目录/${file.name}` })
      const { options, upload } = queue()
      const excessive = readFileUploadSelection(selected, kind)
      expect(excessive).toEqual({ count: 101, files: [] })
      expect(await runFileUploadBatch(excessive, options)).toEqual([])
      expect(upload).not.toHaveBeenCalled()
      const allowed = readFileUploadSelection(selected.slice(0, 100), kind)
      expect(await runFileUploadBatch(allowed, options)).toHaveLength(100)
      expect(upload).toHaveBeenCalledTimes(100)
      expect(upload.mock.calls[0]?.[0]).toEqual({ root: '/second-root', directory: 'chosen',
        path: kind === 'folder' ? '相册/子目录/1.txt' : '1.txt', expectedRevision: null })
    }
  })

  it('跳过超限文件，继续上传存在的合格文件', async () => {
    const selected = [new File([new Uint8Array(FILE_MANAGER_UPLOAD_MAX_BYTES + 1)], 'too-big'), new File([], 'empty')]
    const { options, upload } = queue()
    const results = await runFileUploadBatch(readFileUploadSelection(selected, 'files'), options)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(results.map((result) => result.status)).toEqual(['skipped', 'uploaded'])
    expect(results[1]).toMatchObject({ entry: { size: 0 } })
  })

  it('前 20 个已成功，第 21 个遇忙时只等当前文件，不重传或重复改变等待状态', async () => {
    vi.useFakeTimers()
    const { options, upload, onResult, onProgress } = queue()
    const save = upload.getMockImplementation()!
    let busyResponses = 0
    upload.mockImplementation(async (input, file, signal) => {
      if (input.path === '21.txt' && busyResponses++ < 2) throw httpError('UPLOAD_BUSY')
      return save(input, file, signal)
    })
    const pending = runFileUploadBatch(readFileUploadSelection(files(40), 'files'), options)
    await vi.advanceTimersByTimeAsync(0)
    expect(onProgress).toHaveBeenLastCalledWith('waiting')
    expect(onResult).toHaveBeenCalledTimes(20)
    await vi.advanceTimersByTimeAsync(1000)
    expect(onResult).toHaveBeenCalledTimes(20)
    expect(upload.mock.calls.slice(20).map(([input]) => input.path)).toEqual(['21.txt', '21.txt'])
    expect(onProgress.mock.calls.filter(([status]) => status === 'waiting')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2000)
    const results = await pending
    expect(results).toHaveLength(40)
    expect(results.every((result) => result.status === 'uploaded')).toBe(true)
    expect(upload).toHaveBeenCalledTimes(42)
    expect(upload.mock.calls[22]?.[0].path).toBe('21.txt')
    expect(upload.mock.calls[23]?.[0].path).toBe('22.txt')
  })

  it('重试保留已确认的上传版本；版本有变化必须重新确认', async () => {
    vi.useFakeTimers()
    const { options, upload, onConflict } = queue()
    let confirmVersion: (decision: 'overwrite') => void = () => undefined
    onConflict.mockResolvedValueOnce('overwrite').mockImplementationOnce(() => new Promise((resolve) => { confirmVersion = resolve }))
    upload.mockRejectedValueOnce(httpError('FILE_ALREADY_EXISTS', 'v1'))
      .mockRejectedValueOnce(httpError('UPLOAD_BUSY'))
      .mockRejectedValueOnce(httpError('RESOURCE_VERSION_CONFLICT', 'v2'))
    const pending = runFileUploadBatch(readFileUploadSelection(files(1), 'files'), options)
    await vi.advanceTimersByTimeAsync(1000)
    expect(upload.mock.calls.map(([input]) => input.expectedRevision)).toEqual([null, 'v1', 'v1'])
    expect(onConflict.mock.calls.map(([, changed]) => changed)).toEqual([false, true])
    confirmVersion('overwrite')
    expect(await pending).toMatchObject([{ status: 'uploaded', entry: { overwritten: true } }])
    expect(upload.mock.calls.map(([input]) => input.expectedRevision)).toEqual([null, 'v1', 'v1', 'v2'])
  })

  it('可以跳过同名文件，不可覆盖的同名项目不会要求确认', async () => {
    const { options, upload, onConflict } = queue()
    upload.mockRejectedValueOnce(httpError('FILE_ALREADY_EXISTS', 'v1')).mockRejectedValueOnce(httpError('FILE_ALREADY_EXISTS'))
    const results = await runFileUploadBatch(readFileUploadSelection(files(3), 'files'), options)
    expect(onConflict).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(3)
    expect(results.map((result) => result.status)).toEqual(['skipped', 'failed', 'uploaded'])
  })

  it('取消等待不发送后续文件；在途取消且没有明确结果时保留待确认状态', async () => {
    vi.useFakeTimers()
    const waiting = queue()
    waiting.upload.mockRejectedValueOnce(httpError('UPLOAD_BUSY'))
    const selection = readFileUploadSelection(files(2), 'files')
    const result = runFileUploadBatch(selection, waiting.options)
    await vi.advanceTimersByTimeAsync(0)
    waiting.controller.abort()
    expect(await result).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(waiting.upload).toHaveBeenCalledTimes(1)

    const sending = queue()
    sending.upload.mockImplementationOnce((_input, _file, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new GatewayConnectionError('connection gone')), { once: true })
    }))
    const interrupted = runFileUploadBatch(selection, sending.options)
    sending.controller.abort()
    expect(await interrupted).toMatchObject([{ status: 'unconfirmed', message: expect.stringContaining('刷新文件列表') }])
    expect(sending.upload).toHaveBeenCalledTimes(1)
  })

  it('非上传繁忙的 503、代理 413 和网络异常不自动重传，也不显示原始诊断', async () => {
    const { options, upload, onProgress } = queue()
    upload.mockRejectedValueOnce(httpError('GATEWAY_NOT_READY'))
      .mockRejectedValueOnce(new GatewayConnectionError('connection gone'))
      .mockRejectedValueOnce(new GatewayConnectionError('bad proxy response', 'GATEWAY_INVALID_JSON', 413))
    const results = await runFileUploadBatch(readFileUploadSelection(files(3), 'files'), options)
    expect(upload).toHaveBeenCalledTimes(3)
    expect(onProgress).not.toHaveBeenCalledWith('waiting')
    expect(results).toMatchObject([
      { status: 'failed', message: '暂时无法上传。请稍后再试。' },
      { status: 'unconfirmed', message: expect.stringContaining('刷新文件列表') },
      { status: 'failed', message: expect.stringContaining('上传大小限制') },
    ])
  })
})

describe('文件上传客户端', () => {
  it('保留所选位置、文件名与正文，通过条件头提交新建或已确认的覆盖', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    fetch.mockResolvedValueOnce(Response.json({ code: 50414, msg: '已存在同名文件', data: { currentRevision: 'v1' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: { overwritten: true } }, { status: 200 }))
    const gateway = new KeikoGatewayClient({ baseUrl: 'http://127.0.0.1:16369/workbench', token: 'test-token' })
    const target = { root: '/work & space', directory: '资料/图片', path: '原名+%?#.dat' }
    const body = new Blob([new Uint8Array([0x00, 0xff])], { type: 'image/webp' })
    const { signal } = new AbortController()
    await expect(gateway.uploadFile({ ...target, expectedRevision: null }, body, signal))
      .rejects.toMatchObject({ code: 'FILE_ALREADY_EXISTS', status: 409, currentRevision: 'v1' })
    await expect(gateway.uploadFile({ ...target, expectedRevision: 'v1' }, body, signal)).resolves.toMatchObject({ overwritten: true })
    for (const [index, [address, request]] of fetch.mock.calls.entries()) {
      const url = new URL(String(address))
      const headers = new Headers(request?.headers)
      expect(url.pathname).toBe('/workbench/v1/file-manager/uploads')
      expect(Object.fromEntries(url.searchParams)).toEqual(target)
      expect(request).toMatchObject({ method: 'POST', body, signal })
      expect(headers.get('Authorization')).toBe('Bearer test-token')
      expect(headers.get('Content-Type')).toBe('application/octet-stream')
      expect(headers.get('If-None-Match')).toBe(index === 0 ? '*' : null)
      expect(headers.get('If-Match')).toBe(index === 0 ? null : '"v1"')
    }
  })
})

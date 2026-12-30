import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { AttachmentDocumentReader } from '../src/infrastructure/attachment-document-reader.js'

const fixture = (name: string) => readFile(new URL(`./fixtures/chat-documents/${name}`, import.meta.url))
const signal = new AbortController().signal

describe('受限进程读取真实文档', () => {
  const reader = new AttachmentDocumentReader()

  it('PDF 可查页数、按页续读，空白或纯图形页不当成已读取文字', async () => {
    expect(reader.available, '测试前须编译 Gateway 文档 worker').toBe(true)
    const bytes = await fixture('sample.pdf')
    await expect(reader.inspect('pdf', bytes)).resolves.toBeUndefined()
    await expect(reader.read('pdf', bytes, {}, 512, signal)).resolves.toEqual({ format: 'pdf', pageCount: 3 })
    await expect(reader.read('pdf', bytes, { page: 2 }, 512, signal)).resolves.toEqual({ format: 'pdf', page: 2, text: 'second', noText: false, nextOffset: null })
    await expect(reader.read('pdf', bytes, { page: 3 }, 512, signal)).resolves.toMatchObject({ text: '', noText: true })
    const full = await reader.read('pdf', bytes, { page: 1 }, 512, signal)
    const first = await reader.read('pdf', bytes, { page: 1 }, 94, signal)
    if (!('text' in full && 'text' in first) || first.nextOffset === null) throw new Error('PDF 未按预算提供续读点')
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(94)
    expect(first.nextOffset).toBe(first.text.length)
    const rest = await reader.read('pdf', bytes, { page: 1, offset: first.nextOffset }, 512, signal)
    expect(rest).toMatchObject({ text: full.text.slice(first.nextOffset), nextOffset: null })
    await expect(reader.read('pdf', bytes, { page: 4 }, 512, signal)).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
  })

  it.each(['xlsx', 'xls'] as const)('%s 保持原工作表顺序和实际行列坐标，公式只返回缓存值', async (format) => {
    const bytes = await fixture(`sample.${format}`)
    await expect(reader.inspect(format, bytes)).resolves.toBeUndefined()
    await expect(reader.read(format, bytes, {}, 104, signal)).resolves.toMatchObject({ format, sheetCount: 2,
      sheets: [{ name: 'Summary' }], nextOffset: 1 })
    await expect(reader.read(format, bytes, { offset: 1 }, 128, signal)).resolves.toMatchObject({ sheets: [{ name: 'Report' }], nextOffset: null })
    const range = { sheet: 'Report', row: 4, column: 3, columns: 3, rows: 2 }
    await expect(reader.read(format, bytes, range, 512, signal)).resolves.toEqual({ format, sheet: 'Report', column: 3,
      rows: [{ row: 4, cells: ['detail', 42, 6] }, { row: 5, cells: [null, null, null] }], nextRow: 6 })
    await expect(reader.read(format, bytes, { ...range, row: 6 }, 512, signal)).resolves.toMatchObject({
      rows: [{ row: 6, cells: [null, 'another', null] }, { row: 7, cells: ['last', null, null] }], nextRow: null })
    await expect(reader.read(format, bytes, range, 128, signal)).resolves.toMatchObject({ rows: [{ row: 4 }], nextRow: 5 })
    await expect(reader.read(format, bytes, range, 64, signal)).rejects.toMatchObject({ code: 'TOOL_OUTPUT_TOO_LARGE' })
  })

  it('不接受伪装、损坏文档或取消后的请求，单次失败不影响后续读取', async () => {
    const pdf = await fixture('sample.pdf')
    const xls = await fixture('sample.xls')
    // 一个只含 notes.txt 的正常 ZIP，不是 Office 工作簿。
    await expect(reader.inspect('xlsx', await fixture('not-a-workbook.zip'))).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(reader.inspect('xls', xls.subarray(0, 128))).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(reader.inspect('pdf', pdf.subarray(0, 25))).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(reader.inspect('pdf', await fixture('locked.pdf'))).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID', message: expect.stringContaining('密码保护') })
    const controller = new AbortController()
    const pending = reader.read('pdf', pdf, { page: 1 }, 512, controller.signal)
    // 让解析进程先取得执行槽，再取消该次解析。
    await Promise.resolve()
    controller.abort()
    await expect(pending).rejects.toThrow(/abort/i)
    await expect(reader.read('pdf', pdf, {}, 512, signal)).resolves.toMatchObject({ pageCount: 3 })
  })
})

import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readVerifiedSessionFile } from '../src/infrastructure/sandbox/session-file-reader.js'

async function fixture(value: string) {
  const dir = await mkdtemp(join(tmpdir(), 'keiko-managed-read-'))
  const path = join(dir, 'result.json')
  await writeFile(path, value)
  const expected = { byteSize: Buffer.byteLength(value), sha256: createHash('sha256').update(value).digest('hex') }
  const signal = new AbortController().signal
  return { path, close: () => rm(dir, { recursive: true, force: true }),
    read: (range: { offset?: number; column?: number; limit?: number } = {}, budget = 1024 * 1024, txnSignal = signal) =>
      readVerifiedSessionFile(path, expected, range, budget, txnSignal) }
}

describe('受管文件分段读取', () => {
  it('精确拼接超长单行、转义字符、UTF-8 块边界和换行，游标始终前进', async () => {
    const max = 1009
    const source = '[\n"' + 'x'.repeat(65_531) + '😀\\\\\\n汉'.repeat(18_000) + '"\n]\n'
    const file = await fixture(source)
    try {
      const first = await file.read({ limit: 1 }, max)
      expect(first).toEqual({ text: '[\n', next: { offset: 2, column: 0 } })
      let next = first.next
      let output = first.text
      const positions = new Set()
      while (next) {
        const position = JSON.stringify(next)
        expect(positions.has(position)).toBe(false)
        positions.add(position)
        const page = await file.read(next, max)
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(max)
        expect(page.text).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/u)
        expect(page.text.length).toBeGreaterThan(0)
        output += page.text
        next = page.next
      }
      expect(output).toEqual(source)
      expect(positions.size).toBeGreaterThan(150)
    } finally { await file.close() }
  })

  it('拒绝越界、切断代理对、不足预算以及篡改，EOF 返回 null', async () => {
    const file = await fixture('"😀"\n')
    try {
      await expect(file.read({ column: 2 })).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
      await expect(file.read({ offset: 3 })).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
      await expect(file.read({ column: 8 })).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
      await expect(file.read({}, 24)).rejects.toMatchObject({ code: 'TOOL_OUTPUT_TOO_LARGE' })
      await expect(file.read({ offset: 2 })).resolves.toEqual({ text: '', next: null })
      const controller = new AbortController()
      controller.abort(new Error('cancelled'))
      await expect(file.read({}, 1024, controller.signal)).rejects.toThrow('cancelled')
      await writeFile(file.path, '"😁"\n')
      await expect(file.read()).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    } finally { await file.close() }
  })
})

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ToolContext } from '@keiko/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPiTools } from '../src/pi-tools.js'

const tools = new Map(createPiTools().map((tool) => [tool.definition.name, tool]))
let cwd: string

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-file-tools-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(cwd, { recursive: true, force: true })
})

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDirectory: cwd,
    allowedRoots: [cwd],
    autoAllowedRoots: [cwd],
    accessMode: 'auto',
    toolCallId: 'file_call',
    deadline: new Date(Date.now() + 10_000).toISOString(),
    maxOutputBytes: 50 * 1024,
    signal: new AbortController().signal,
    ...overrides,
  }
}

function runTool(name: string, input: unknown, overrides?: Partial<ToolContext>) {
  return tools.get(name)!.execute(input, context(overrides))
}

describe('read 分页', () => {
  it('越界偏移给出总行数和纠正方式，有效偏移仍能读到最后一页', async () => {
    const name = 'source.ts'
    const lines = Array.from({ length: 1296 }, (_, index) => `line ${index + 1}`)
    fs.writeFileSync(path.join(cwd, name), lines.join('\n'))

    await expect(runTool('read', { path: name, offset: 3700 })).rejects.toMatchObject({
      code: 'TOOL_ARGUMENT_INVALID',
      message: expect.stringMatching(/^Offset 3700 is beyond end of file \(1296 lines total\)\..*omit offset to read from line 1\./),
    })
    const page = await runTool('read', { path: name, offset: 1295, limit: 1 })
    expect(page.output).toContain('Use offset=1296 to continue.')
    expect(await runTool('read', { path: name, offset: 1296, limit: 1 })).toMatchObject({
      status: 'succeeded', output: 'line 1296',
    })
  })
})

describe('文件工具使用已授权的原始路径', () => {
  it('保留前导 @ 和 Unicode 空格，读写与差异均指向同一文件', async () => {
    const name = '@会議　メモ.md'
    const target = path.join(cwd, name)
    const sibling = path.join(cwd, '@会議 メモ.md')
    fs.writeFileSync(sibling, 'another file')
    const input = { path: name, content: 'first line\nsecond line' }
    const written = await runTool('write', input)
    expect(input.path).toBe(name)
    expect(written.fileChange).toMatchObject({ path: target, kind: 'added' })
    expect(await runTool('read', { path: name, offset: 2 })).toMatchObject({ output: 'second line' })

    const edited = await runTool('edit', { path: name, edits: [{ oldText: 'first line', newText: 'changed' }] })
    expect(edited.output).toBe(`Successfully replaced 1 block(s) in ${name}.`)
    expect(edited.fileChange).toMatchObject({ path: target, kind: 'modified' })
    expect(fs.readFileSync(target, 'utf8')).toBe('changed\nsecond line')
    expect(fs.readFileSync(sibling, 'utf8')).toBe('another file')
    expect((await runTool('ls', {})).output.split('\n')).toContain(name)
  })

  it('返回授权路径的图片内容及文件名', async () => {
    const name = '@图　片.png'
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
    fs.writeFileSync(path.join(cwd, name), Buffer.from(png, 'base64'))
    const result = await runTool('read', { path: name })
    expect(result.status).toBe('succeeded')
    expect(result.output).toContain(`Read image file ${path.join(cwd, name)} [image/png]`)
    expect(result.output).toContain('[image:image/png]')
  })

  it.each(['auto', 'full'] as const)('%s 下不存在的原名不会使用另一种拼写', async (accessMode) => {
    fs.writeFileSync(path.join(cwd, 'notes today.md'), 'other file')
    fs.mkdirSync(path.join(cwd, 'notes today'))
    const file = 'notes　today.md'
    const directory = 'notes　today'
    expect((await runTool('read', { path: file }, { accessMode })).output).toBe(`File not found: ${path.join(cwd, file)}`)
    for (const name of ['ls', 'find']) {
      expect((await runTool(name, { path: directory, ...(name === 'find' ? { pattern: '*.md' } : {}) }, { accessMode })).output)
        .toBe(`Directory not found: ${path.join(cwd, directory)}`)
    }
  })

  it('保留排除目录、不可读目标和错误路径类型的失败语义', async () => {
    const blocked = path.join(cwd, 'private')
    fs.mkdirSync(blocked)
    const target = path.join(blocked, 'notes.md')
    fs.writeFileSync(target, 'fixture')
    await expect(runTool('read', { path: target }, { excludedRoots: [blocked] })).rejects.toMatchObject({ code: 'PATH_ESCAPE' })
    await expect(runTool('write', { path: path.join(blocked, 'new.md'), content: '' }, { excludedRoots: [blocked] }))
      .rejects.toMatchObject({ code: 'PATH_ESCAPE' })
    await expect(runTool('ls', { path: target })).rejects.toMatchObject({ code: 'NOT_A_DIRECTORY' })
    vi.spyOn(fs.promises, 'access').mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
    await expect(runTool('read', { path: target })).rejects.toMatchObject({ code: 'EACCES' })
  })

  it('Full 下仍只从发布 Skill 的清单读取且拒绝修改', async () => {
    const root = path.join(cwd, '@技能　资料')
    const entry = '@说明　文件.md'
    const body = 'Skill content'
    const manifest = '{}'
    const digest = (text: string) => crypto.createHash('sha256').update(text).digest('hex')
    fs.mkdirSync(root)
    fs.writeFileSync(path.join(root, 'manifest.json'), manifest)
    fs.writeFileSync(path.join(root, entry), body)
    const overrides = {
      accessMode: 'full',
      skillResources: [{ bundleId: 'test_bundle', root, manifestSha256: digest(manifest), files: [
        { path: entry, size: Buffer.byteLength(body), sha256: digest(body) },
      ] }],
      isPublishedSkillPath: (target: string) => target === root || target.startsWith(root + path.sep),
    } satisfies Partial<ToolContext>
    expect((await runTool('read', { path: path.join(root, entry) }, overrides)).output).toBe(body)
    await expect(runTool('read', { path: path.join(root, entry), offset: 2 }, overrides)).rejects.toMatchObject({
      code: 'TOOL_ARGUMENT_INVALID',
    })
    expect((await runTool('ls', { path: root }, overrides)).output).toBe(entry)
    expect((await runTool('find', { path: root, pattern: '*.md' }, overrides)).output).toBe(entry)
    await expect(runTool('read', { path: path.join(root, 'manifest.json') }, overrides)).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
    await expect(runTool('write', { path: path.join(root, entry), content: 'changed' }, overrides)).rejects.toMatchObject({ code: 'TOOL_DENIED' })
    expect(fs.readFileSync(path.join(root, entry), 'utf8')).toBe(body)
  })
})

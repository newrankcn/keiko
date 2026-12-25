import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPiTools } from '../src/pi-tools.js'
import {
  buildNoMatchesMessage,
  classifyRipgrepArgumentError,
  isSmartCaseInsensitive,
  needsMultilineMode,
  normalizeGrepGlob,
  repairRustRegexPattern,
} from '../src/search-patterns.js'
import { createLocalGrepDefinition } from '../src/search-tools.js'
import { assertToolArgumentsValid, assertToolSchemaSupported, prepareToolArguments } from '../src/tool-arguments.js'

const runRipgrepIntegration = process.env.GITHUB_ACTIONS === 'true' || process.env.KEIKO_RG_PATH !== undefined
const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-search-tools-test-')))
  tempDirs.push(dir)
  return dir
}

function getText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  return result.content[0]?.type === 'text' ? (result.content[0].text ?? '') : ''
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('search-patterns helpers', () => {
  it('repairs unescaped non-quantifier braces while preserving valid Rust regex constructs', () => {
    const screenshotPattern = 'description.*有序引用|"content":{"type":"string"},"id"|"id":{'
    expect(repairRustRegexPattern(screenshotPattern)).toEqual({
      repaired: 'description.*有序引用|"content":\\{"type":"string"\\},"id"|"id":\\{',
      changed: true,
    })

    // 合法量词、字符类、Unicode 属性与十六进制转义保持原样
    for (const untouched of [
      'a{2,5}',
      'foo{3}',
      'bar{1,}',
      '[{abc}]',
      '[a-z&&[^c{}]]',
      '\\p{Han}+',
      '\\P{ASCII}',
      '\\u{4e00}',
      '\\{already\\}',
      'foo(',
      'a{,3}',
    ]) {
      expect(repairRustRegexPattern(untouched)).toEqual({ repaired: untouched, changed: false })
    }

    // 反斜杠本身被转义后跟随裸大括号仍可正确修复
    expect(repairRustRegexPattern('\\\\{"a":1}')).toEqual({
      repaired: '\\\\\\{"a":1\\}',
      changed: true,
    })
  })

  it('normalizes grep globs, smart-case and multiline detection', () => {
    expect(normalizeGrepGlob('./src/*.ts', 'linux')).toBe('src/*.ts')
    expect(normalizeGrepGlob('!./dist/**', 'linux')).toBe('!dist/**')
    expect(normalizeGrepGlob('.\\src\\**\\*.ts', 'win32')).toBe('src/**/*.ts')
    expect(normalizeGrepGlob('!.\\dist\\**', 'win32')).toBe('!dist/**')

    expect(isSmartCaseInsensitive('*readme*')).toBe(true)
    expect(isSmartCaseInsensitive('*README*')).toBe(false)
    expect(isSmartCaseInsensitive('有序引用')).toBe(true)

    expect(needsMultilineMode(['foo\nbar'], true)).toBe(true)
    expect(needsMultilineMode(['foo\\nbar'], false)).toBe(true)
    expect(needsMultilineMode(['foo\\nbar'], true)).toBe(false)
    expect(needsMultilineMode(['foo\\\\nbar'], false)).toBe(false)
  })

  it('classifies ripgrep argument errors and builds concise 0-match guidance', () => {
    expect(classifyRipgrepArgumentError('rg: regex parse error:\n  error: look-around is not supported', false)?.kind).toBe('regex')
    expect(classifyRipgrepArgumentError('rg: regex parse error:\n  error: look-around is not supported', false)?.guidance).toContain('look-around')
    expect(classifyRipgrepArgumentError("rg: error parsing glob '[unclosed'", true)?.kind).toBe('glob')
    expect(classifyRipgrepArgumentError('rg: unrecognized file type: foo', false)?.kind).toBe('type')
    expect(classifyRipgrepArgumentError('rg: IO error: permission denied', false)).toBeUndefined()

    const literalRegexHint = buildNoMatchesMessage({
      literal: true,
      patterns: ['foo|bar'],
      includeIgnored: false,
      redactSecrets: false,
    })
    expect(literalRegexHint).toContain('literal=true')
    expect(literalRegexHint).toContain('includeIgnored=true')

    expect(buildNoMatchesMessage({
      literal: true,
      patterns: ['secret|token'],
      glob: '*.ts',
      includeIgnored: false,
      redactSecrets: true,
    })).toBe('No matches found')
  })

  it('keeps grep and find JSON Schemas valid and backward-compatible with legacy persisted calls', () => {
    const tools = createPiTools()
    const grepTool = tools.find((item) => item.definition.name === 'grep')!
    const findTool = tools.find((item) => item.definition.name === 'find')!

    expect(() => assertToolSchemaSupported(grepTool.definition.parameters)).not.toThrow()
    expect(() => assertToolSchemaSupported(findTool.definition.parameters)).not.toThrow()

    // 历史已登记参数仅含旧字段，恢复时严格 validate 必须继续通过
    expect(() => assertToolArgumentsValid(grepTool.definition.parameters, { pattern: 'foo', literal: false, limit: 50 })).not.toThrow()
    expect(() => assertToolArgumentsValid(findTool.definition.parameters, { pattern: '*.ts', path: 'src' })).not.toThrow()

    // 新参数组合通过 parse 与严格 validate
    const newInput = {
      patterns: ['"content":{"type":"string"}', 'orderedRef'],
      literal: true,
      outputMode: 'files_with_matches',
      includeIgnored: true,
      offset: 10,
      maxPerFile: 5,
      type: 'ts',
    }
    const prepared = prepareToolArguments({ parameters: grepTool.definition.parameters }, newInput)
    expect(prepared).toEqual(newInput)
    expect(() => assertToolArgumentsValid(grepTool.definition.parameters, prepared)).not.toThrow()

    // 非法 outputMode 拒绝
    expect(() => assertToolArgumentsValid(grepTool.definition.parameters, { pattern: 'foo', outputMode: 'invalid' }))
      .toThrow(/TOOL_ARGUMENT_INVALID/)
  })
})

describe('grep real ripgrep integration', () => {
  it.runIf(runRipgrepIntegration)('defaults to regex + smart-case and auto-repairs unescaped literal braces', async () => {
    const dir = createTempDir()
    fs.writeFileSync(path.join(dir, 'sample.ts'), [
      'export const TaskRuntime = 1',
      'const description = "支持有序引用"',
      'const schema = {"content":{"type":"string"},"id":123}',
    ].join('\n') + '\n')

    const grep = createLocalGrepDefinition(dir)

    // 默认正则：无需传 literal=false 即可使用 | 与 .*
    const regexResult = await grep.execute('call_1', { pattern: 'description.*有序引用|TaskRuntime' }, undefined, undefined, undefined as never)
    expect(getText(regexResult)).toContain('sample.ts:1:')
    expect(getText(regexResult)).toContain('sample.ts:2:')

    // 默认 smart-case：全小写命中驼峰，含大写精确匹配
    const lowerResult = await grep.execute('call_2', { pattern: 'taskruntime' }, undefined, undefined, undefined as never)
    expect(getText(lowerResult)).toContain('sample.ts:1:')
    const upperMiss = await grep.execute('call_3', { pattern: 'Taskruntime' }, undefined, undefined, undefined as never)
    expect(getText(upperMiss)).toContain('No matches found')

    // 显式 ignoreCase=false 强制区分大小写
    const forcedCaseSensitive = await grep.execute('call_4', { pattern: 'taskruntime', ignoreCase: false } as never, undefined, undefined, undefined as never)
    expect(getText(forcedCaseSensitive)).toContain('No matches found')

    // 截图复现案例：混合正则与裸 JSON 大括号自动修复并透明提示
    const repairedResult = await grep.execute(
      'call_5',
      { pattern: 'description.*有序引用|"content":{"type":"string"},"id"|"id":{' },
      undefined,
      undefined,
      undefined as never,
    )
    const repairedText = getText(repairedResult)
    expect(repairedText).toContain('sample.ts:2:')
    expect(repairedText).toContain('sample.ts:3:')
    expect(repairedText).toContain('Auto-escaped')

    // 真正歧义/不支持的正则继续返回 TOOL_ARGUMENT_INVALID
    await expect(
      grep.execute('call_6', { pattern: 'foo(' }, undefined, undefined, undefined as never),
    ).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
    await expect(
      grep.execute('call_7', { pattern: '(?=TaskRuntime)' }, undefined, undefined, undefined as never),
    ).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
  })

  it.runIf(runRipgrepIntegration)('anchors glob relative to path, strips leading ./, excludes .git and supports includeIgnored', async () => {
    const dir = createTempDir()
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'NEEDLE_IN_GIT\n')
    fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n')
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'dist', 'bundle.js'), 'const x = "NEEDLE_IGNORED"\n')
    fs.mkdirSync(path.join(dir, 'apps', 'web', 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'apps', 'web', 'src', 'app.ts'), 'export const hit = "NEEDLE_WEB"\n')
    fs.writeFileSync(path.join(dir, 'apps', 'web', 'other.ts'), 'export const other = "NEEDLE_WEB"\n')

    const grep = createLocalGrepDefinition(dir)

    // 子目录 path + 相对 glob（含前导 ./）
    const subResult = await grep.execute(
      'call_1',
      { pattern: 'NEEDLE_WEB', path: 'apps/web', glob: './src/**/*.ts' },
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(subResult)).toContain('src/app.ts:1:')
    expect(getText(subResult)).not.toContain('other.ts')

    // 默认排除 .git 与 .gitignore
    const gitSkip = await grep.execute('call_2', { pattern: 'NEEDLE_IN_GIT' }, undefined, undefined, undefined as never)
    expect(getText(gitSkip)).toContain('No matches found')
    const ignoredSkip = await grep.execute('call_3', { pattern: 'NEEDLE_IGNORED' }, undefined, undefined, undefined as never)
    expect(getText(ignoredSkip)).toContain('No matches found')
    expect(getText(ignoredSkip)).toContain('includeIgnored=true')

    // includeIgnored=true 可命中 dist/，但仍不扫入 .git/
    const included = await grep.execute(
      'call_4',
      { pattern: 'NEEDLE_IGNORED', includeIgnored: true } as never,
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(included)).toContain('dist/bundle.js:1:')
    const stillNoGit = await grep.execute(
      'call_5',
      { pattern: 'NEEDLE_IN_GIT', includeIgnored: true } as never,
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(stillNoGit)).toContain('No matches found')
  })

  it.runIf(runRipgrepIntegration)('supports patterns[], outputMode, maxPerFile, offset, multiline, type and oversized lines', async () => {
    const dir = createTempDir()
    fs.writeFileSync(path.join(dir, 'alpha.ts'), Array.from({ length: 20 }, (_, i) => `const a${i} = "TOKEN_SHARED"`).join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'beta.ts'), 'const b = "TOKEN_SHARED"\nconst json = {"k":"v"}\nfunction demo(\n  arg: string\n) {}\n')
    fs.writeFileSync(path.join(dir, 'gamma.md'), 'TOKEN_SHARED in markdown\n')
    // 单行超过 1 MiB 的压缩文件
    fs.writeFileSync(path.join(dir, 'minified.js'), 'x'.repeat(1_200_000) + 'TOKEN_SHARED' + 'y'.repeat(100) + '\n')

    const grep = createLocalGrepDefinition(dir)

    // 1. 单文件默认 maxPerFile=15 防止 alpha.ts 淹没 beta.ts，同时跳过超 1 MiB 行不崩溃
    const contentRes = await grep.execute('call_1', { pattern: 'TOKEN_SHARED' }, undefined, undefined, undefined as never)
    const contentText = getText(contentRes)
    expect(contentText).toContain('alpha.ts:1:')
    expect(contentText).toContain('beta.ts:1:')
    expect(contentText).toContain('capped at 15 matches each')
    expect(contentText).toContain('Skipped 1 oversized line(s) > 1 MiB (minified.js)')

    // 2. 单文件目标不受 15 条上限限制
    const singleFileRes = await grep.execute('call_2', { pattern: 'TOKEN_SHARED', path: 'alpha.ts' }, undefined, undefined, undefined as never)
    expect(getText(singleFileRes)).toContain('alpha.ts:20:')
    expect(getText(singleFileRes)).not.toContain('capped at')

    // 3. outputMode = files_with_matches + offset/limit 分页
    const filesPage1 = await grep.execute(
      'call_3',
      { pattern: 'TOKEN_SHARED', outputMode: 'files_with_matches', limit: 2, offset: 0 } as never,
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(filesPage1)).toContain('alpha.ts\nbeta.ts')
    expect(getText(filesPage1)).toContain('Use offset=2')

    const filesPage2 = await grep.execute(
      'call_4',
      { pattern: 'TOKEN_SHARED', outputMode: 'files_with_matches', limit: 2, offset: 2 } as never,
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(filesPage2)).toContain('gamma.md')
    expect(getText(filesPage2)).toContain('minified.js')

    // 4. outputMode = count + type 过滤
    const countRes = await grep.execute(
      'call_5',
      { pattern: 'TOKEN_SHARED', outputMode: 'count', type: 'ts' } as never,
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(countRes)).toContain('alpha.ts: 20')
    expect(getText(countRes)).toContain('beta.ts: 1')
    expect(getText(countRes)).not.toContain('gamma.md')

    // 5. patterns[] + literal=true 多字面量无转义搜索
    const multiLiteral = await grep.execute(
      'call_6',
      { patterns: ['{"k":"v"}', 'markdown'], literal: true } as never,
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(multiLiteral)).toContain('beta.ts:2:')
    expect(getText(multiLiteral)).toContain('gamma.md:1:')

    // 6. 自动多行匹配
    const multilineRes = await grep.execute(
      'call_7',
      { pattern: 'function demo\\(\\n\\s*arg: string' },
      undefined,
      undefined,
      undefined as never,
    )
    expect(getText(multilineRes)).toContain('beta.ts:3: function demo(')
    expect(getText(multilineRes)).toContain('beta.ts:4:   arg: string')

    // 7. 非法 glob / type 归一化为 TOOL_ARGUMENT_INVALID
    await expect(
      grep.execute('call_8', { pattern: 'TOKEN_SHARED', glob: '[unclosed' }, undefined, undefined, undefined as never),
    ).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })
    await expect(
      grep.execute('call_9', { pattern: 'TOKEN_SHARED', type: 'no_such_lang' } as never, undefined, undefined, undefined as never),
    ).rejects.toMatchObject({ code: 'TOOL_ARGUMENT_INVALID' })

    // 8. 秘密调用脱敏并抑制错误诊断详情
    const redactedGrep = createLocalGrepDefinition(dir, (value) => value.replaceAll('TOKEN_SHARED', '[REDACTED]'))
    const redactedRes = await redactedGrep.execute('call_10', { pattern: 'TOKEN_SHARED', path: 'beta.ts' }, undefined, undefined, undefined as never)
    expect(getText(redactedRes)).toContain('[REDACTED]')
    expect(getText(redactedRes)).not.toContain('TOKEN_SHARED')
    await expect(
      redactedGrep.execute('call_11', { pattern: 'foo(' }, undefined, undefined, undefined as never),
    ).rejects.toMatchObject({
      code: 'TOOL_ARGUMENT_INVALID',
      message: expect.stringContaining('suppressed for secret-bound calls'),
    })
  })
})

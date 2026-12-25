import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CODEMODE_TOOL_VERSION } from '../src/codemode.js'
import { createMemoryTools } from '../src/memory-tools.js'
import { createPiTools, matchesSkillFindPattern } from '../src/pi-tools.js'
import { createWebTools } from '../src/web-tools.js'
import { createLocalFindDefinition, normalizeFindPattern } from '../src/search-tools.js'

// GitHub CI 必跑真实 rg；本地仅在显式提供路径时运行，不探测系统 PATH。
const runRipgrepIntegration = process.env.GITHUB_ACTIONS === 'true' || process.env.KEIKO_RG_PATH !== undefined
const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-find-tools-test-')))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('find pattern normalization and Skill bundle matching', () => {
  it('strips leading ./ prefixes and normalizes Windows separators', () => {
    expect(normalizeFindPattern('./src/*.ts', 'linux')).toBe('src/*.ts')
    expect(normalizeFindPattern('././docs/**/*.md', 'linux')).toBe('docs/**/*.md')
    expect(normalizeFindPattern('.\\src\\**\\*.ts', 'win32')).toBe('src/**/*.ts')
  })

  it('matches Skill bundle patterns with Pi 1.6.0+ relative-root, basename and smart-case semantics', () => {
    expect(matchesSkillFindPattern('guide.md', '*.md')).toBe(true)
    expect(matchesSkillFindPattern('docs/guide.md', '*.md')).toBe(true)
    expect(matchesSkillFindPattern('docs/README.md', '*readme*')).toBe(true)
    expect(matchesSkillFindPattern('docs/readme.md', '*README*')).toBe(false)
    expect(matchesSkillFindPattern('docs/guide.md', './docs/*.md')).toBe(true)
    expect(matchesSkillFindPattern('docs/guide.md', 'docs/*.md')).toBe(true)
    expect(matchesSkillFindPattern('nested/docs/guide.md', 'docs/*.md')).toBe(false)
    expect(matchesSkillFindPattern('nested/docs/guide.md', '**/docs/*.md')).toBe(true)
  })

  it.runIf(runRipgrepIntegration)('matches rooted, recursive, basename, smart-case, includeIgnored and mtime-sorted patterns with real ripgrep', async () => {
    expect(process.env.KEIKO_RG_PATH, '集成测试需要显式配置 Keiko 的 rg 路径（KEIKO_RG_PATH）').toBeTruthy()
    const dir = createTempDir()
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n')
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'pkg', 'src'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
    const oldFile = path.join(dir, 'src', 'a.ts')
    const newFile = path.join(dir, 'pkg', 'src', 'b.ts')
    fs.writeFileSync(oldFile, 'export const a = 1\n')
    fs.writeFileSync(newFile, 'export const b = 2\n')
    fs.writeFileSync(path.join(dir, 'README.md'), '# Readme\n')
    fs.writeFileSync(path.join(dir, 'dist', 'out.ts'), 'export const out = 3\n')
    fs.utimesSync(oldFile, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'))
    fs.utimesSync(newFile, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))

    const find = createLocalFindDefinition(dir)

    const withDotSlash = await find.execute('call_1', { pattern: './src/*.ts' }, undefined, undefined, undefined as never)
    expect(withDotSlash.content[0]?.type === 'text' ? withDotSlash.content[0].text : '').toBe('src/a.ts')

    const relativeAnchored = await find.execute('call_2', { pattern: 'src/*.ts' }, undefined, undefined, undefined as never)
    expect(relativeAnchored.content[0]?.type === 'text' ? relativeAnchored.content[0].text : '').toBe('src/a.ts')

    const deep = await find.execute('call_3', { pattern: '**/src/*.ts' }, undefined, undefined, undefined as never)
    const deepLines = (deep.content[0]?.type === 'text' ? deep.content[0].text : '').split('\n')
    expect(deepLines).toEqual(['pkg/src/b.ts', 'src/a.ts'])

    const bare = await find.execute('call_4', { pattern: '*.ts' }, undefined, undefined, undefined as never)
    const bareLines = (bare.content[0]?.type === 'text' ? bare.content[0].text : '').split('\n')
    expect(bareLines).toEqual(['pkg/src/b.ts', 'src/a.ts'])

    // smart-case：全小写命中 README.md，含大写严格区分大小写
    const smartLower = await find.execute('call_5', { pattern: '*readme*' }, undefined, undefined, undefined as never)
    expect(smartLower.content[0]?.type === 'text' ? smartLower.content[0].text : '').toBe('README.md')
    const smartUpperMiss = await find.execute('call_6', { pattern: '*Readme*' }, undefined, undefined, undefined as never)
    expect(smartUpperMiss.content[0]?.type === 'text' ? smartUpperMiss.content[0].text : '').toContain('No files found')

    // includeIgnored=true 可包含 .gitignore 中的 dist/out.ts
    const withIgnored = await find.execute('call_7', { pattern: '*.ts', includeIgnored: true } as never, undefined, undefined, undefined as never)
    const withIgnoredLines = (withIgnored.content[0]?.type === 'text' ? withIgnored.content[0].text : '').split('\n')
    expect(withIgnoredLines).toContain('dist/out.ts')
  })
})

describe('built-in tool versions', () => {
  it('uses stable builtin version identifier across Pi, codemode and memory tools', () => {
    const piTools = createPiTools()
    expect(piTools.length).toBeGreaterThan(0)
    for (const tool of piTools) {
      expect(tool.version).toBe('builtin')
    }
    expect(CODEMODE_TOOL_VERSION).toBe('builtin')

    const memoryTools = createMemoryTools({} as never, {} as never, {} as never)
    for (const tool of memoryTools) {
      expect(tool.version).toBe('builtin')
    }

    const webTools = createWebTools()
    expect(webTools.map((tool) => tool.definition.name)).toEqual(['websearch', 'webfetch'])
    for (const tool of webTools) {
      expect(tool.version).toBe('builtin')
      expect(tool.defaultPolicy).toBe('ask')
    }
  })
})

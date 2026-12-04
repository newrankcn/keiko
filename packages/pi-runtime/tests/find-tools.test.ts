import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CODEMODE_TOOL_VERSION } from '../src/codemode.js'
import { createMemoryTools } from '../src/memory-tools.js'
import { createPiTools, matchesSkillFindPattern } from '../src/pi-tools.js'
import { createLocalFindDefinition, normalizeFindPattern } from '../src/search-tools.js'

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

  it('matches Skill bundle patterns with Pi 1.6.0+ relative-root and basename semantics', () => {
    expect(matchesSkillFindPattern('guide.md', '*.md')).toBe(true)
    expect(matchesSkillFindPattern('docs/guide.md', '*.md')).toBe(true)
    expect(matchesSkillFindPattern('docs/guide.md', './docs/*.md')).toBe(true)
    expect(matchesSkillFindPattern('docs/guide.md', 'docs/*.md')).toBe(true)
    expect(matchesSkillFindPattern('nested/docs/guide.md', 'docs/*.md')).toBe(false)
    expect(matchesSkillFindPattern('nested/docs/guide.md', '**/docs/*.md')).toBe(true)
  })

  it('finds ./src/*.ts and anchors src/*.ts relative to search root in createLocalFindDefinition', async () => {
    const dir = createTempDir()
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'pkg', 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1\n')
    fs.writeFileSync(path.join(dir, 'pkg', 'src', 'b.ts'), 'export const b = 2\n')

    const find = createLocalFindDefinition(dir)

    const withDotSlash = await find.execute('call_1', { pattern: './src/*.ts' }, undefined, undefined, undefined as never)
    expect(withDotSlash.content[0]?.type === 'text' ? withDotSlash.content[0].text : '').toBe('src/a.ts')

    const relativeAnchored = await find.execute('call_2', { pattern: 'src/*.ts' }, undefined, undefined, undefined as never)
    expect(relativeAnchored.content[0]?.type === 'text' ? relativeAnchored.content[0].text : '').toBe('src/a.ts')

    const deep = await find.execute('call_3', { pattern: '**/src/*.ts' }, undefined, undefined, undefined as never)
    const deepLines = (deep.content[0]?.type === 'text' ? deep.content[0].text : '').split('\n').sort()
    expect(deepLines).toEqual(['pkg/src/b.ts', 'src/a.ts'])

    const bare = await find.execute('call_4', { pattern: '*.ts' }, undefined, undefined, undefined as never)
    const bareLines = (bare.content[0]?.type === 'text' ? bare.content[0].text : '').split('\n').sort()
    expect(bareLines).toEqual(['pkg/src/b.ts', 'src/a.ts'])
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
  })
})

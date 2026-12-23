import { describe, expect, it } from 'vitest'
import { hasLeadingMarkdownH1 } from '../src/features/file-preview/plan-markdown.js'

describe('hasLeadingMarkdownH1', () => {
  it('detects leading ATX and Setext H1 headings after blank lines or BOM', () => {
    expect(hasLeadingMarkdownH1('# 方案标题\n\n正文')).toBe(true)
    expect(hasLeadingMarkdownH1('\uFEFF\n  \n   # 带缩进标题\n正文')).toBe(true)
    expect(hasLeadingMarkdownH1('Setext 主标题\n===\n\n正文')).toBe(true)
  })

  it('does not treat H2, plain text, comments in code fences, or malformed hashes as H1', () => {
    expect(hasLeadingMarkdownH1('## 二级标题\n\n正文')).toBe(false)
    expect(hasLeadingMarkdownH1('#缺少空格')).toBe(false)
    expect(hasLeadingMarkdownH1('```sh\n# shell comment\n```')).toBe(false)
    expect(hasLeadingMarkdownH1('> [!IMPORTANT]\n> 决策说明\n\n# 后置标题')).toBe(false)
    expect(hasLeadingMarkdownH1('   \n\n')).toBe(false)
  })
})

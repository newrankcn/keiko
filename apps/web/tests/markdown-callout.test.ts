import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { defaultComponents } from 'streamdown'
import { describe, expect, it } from 'vitest'
import { MarkdownBlockquote, parseMarkdownCallout } from '../src/ui/markdown-callout.js'

describe('markdown-callout', () => {
  it('parses all five GitHub callout kinds with inline text and remark-breaks nodes', () => {
    const cases = [
      ['NOTE', '[!NOTE]\n需要关注的说明'],
      ['TIP', '[!tip] 直接复用现有工具'],
      ['IMPORTANT', '[!IMPORTANT]'],
      ['WARNING', '[!WARNING]\n可能产生冲突'],
      ['CAUTION', '[!CAUTION]\n删除操作不可逆'],
    ] as const

    for (const [kind, firstText] of cases) {
      const parsed = parseMarkdownCallout(
        createElement('p', null, firstText, createElement('br'), '补充行'),
      )
      expect(parsed?.kind).toBe(kind)
      expect(parsed?.body).toHaveLength(1)
    }
  })

  it('supports Streamdown default paragraph component and strips leading br cleanly', () => {
    const paragraph = createElement(
      defaultComponents.p,
      null,
      '[!IMPORTANT]',
      createElement('br'),
      '\n推荐方案 A：返回 409 拒绝覆盖',
    )
    const html = renderToStaticMarkup(createElement(MarkdownBlockquote, null, paragraph))

    expect(html).toContain('data-markdown-callout="important"')
    expect(html).toContain('data-reference-excluded=""')
    expect(html).toContain('重要')
    expect(html).toContain('推荐方案 A：返回 409 拒绝覆盖')
    expect(html).not.toContain('[!IMPORTANT]')
    expect(html).not.toContain('<br/>')
  })

  it('drops empty first marker paragraph when body lives in following list or paragraph', () => {
    const parsed = parseMarkdownCallout([
      createElement('p', { key: 'marker' }, '[!WARNING]'),
      createElement('ul', { key: 'list' }, createElement('li', null, '先重载再写入')),
    ])

    expect(parsed?.kind).toBe('WARNING')
    expect(parsed?.body).toHaveLength(1)
    const html = renderToStaticMarkup(createElement('div', null, ...(parsed?.body ?? [])))
    expect(html).toContain('<ul><li>先重载再写入</li></ul>')
    expect(html).not.toContain('<p>')
  })

  it('keeps normal blockquotes and unknown markers untouched', () => {
    expect(parseMarkdownCallout(createElement('p', null, '普通引用正文'))).toBeNull()
    expect(parseMarkdownCallout(createElement('p', null, '[!UNKNOWN]\n内容'))).toBeNull()

    const html = renderToStaticMarkup(
      createElement(MarkdownBlockquote, null, createElement('p', null, '普通引用正文')),
    )
    expect(html).toBe('<blockquote><p>普通引用正文</p></blockquote>')
  })
})

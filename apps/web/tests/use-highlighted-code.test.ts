import { afterEach, describe, expect, it } from 'vitest'
import type { ThemedToken } from 'shiki/core'
import {
  clearHighlightCache,
  readCachedHighlight,
  writeCachedHighlight,
} from '../src/ui/use-highlighted-code.js'

function makeTokens(lineCount: number, tokensPerLine = 2): ThemedToken[][] {
  return Array.from({ length: lineCount }, () =>
    Array.from({ length: tokensPerLine }, () => ({ content: 'tok', offset: 0 })),
  )
}

afterEach(() => {
  clearHighlightCache()
})

describe('use-highlighted-code 有界 LRU 高亮缓存', () => {
  it('命中缓存返回原引用并刷新 LRU 热度，超出条目上限时淘汰最久未用项', () => {
    const firstTokens = makeTokens(1, 1)
    writeCachedHighlight('ts:dark\nk-0', 'const a = 0', firstTokens)
    for (let i = 1; i < 160; i += 1) {
      writeCachedHighlight(`ts:dark\nk-${i}`, `const a = ${i}`, makeTokens(1, 1))
    }

    // 读取 k-0 刷新其热度，使 k-1 成为最久未用项
    expect(readCachedHighlight('ts:dark\nk-0')).toBe(firstTokens)

    // 再写入第 161 条，k-1 被淘汰，k-0 保留
    writeCachedHighlight('ts:dark\nk-160', 'const a = 160', makeTokens(1, 1))
    expect(readCachedHighlight('ts:dark\nk-0')).toBe(firstTokens)
    expect(readCachedHighlight('ts:dark\nk-1')).toBeUndefined()
    expect(readCachedHighlight('ts:dark\nk-160')).toBeDefined()
  })

  it('超出 token 成本上限时自动淘汰旧条目，且超大代码块跳过缓存', () => {
    // 每条约 15_000+ token 成本，写入 3 条超过 40_000 上限时必须淘汰最早条目
    writeCachedHighlight('ts:dark\nheavy-1', 'x', makeTokens(150, 100))
    writeCachedHighlight('ts:dark\nheavy-2', 'x', makeTokens(150, 100))
    writeCachedHighlight('ts:dark\nheavy-3', 'x', makeTokens(150, 100))
    expect(readCachedHighlight('ts:dark\nheavy-1')).toBeUndefined()
    expect(readCachedHighlight('ts:dark\nheavy-2')).toBeDefined()
    expect(readCachedHighlight('ts:dark\nheavy-3')).toBeDefined()

    // 超过 32 KiB 的代码片段直接跳过缓存，不挤出已有缓存
    const oversized = 'a'.repeat(32 * 1024 + 1)
    writeCachedHighlight('ts:dark\noversized', oversized, makeTokens(1, 1))
    expect(readCachedHighlight('ts:dark\noversized')).toBeUndefined()
    expect(readCachedHighlight('ts:dark\nheavy-3')).toBeDefined()
  })
})

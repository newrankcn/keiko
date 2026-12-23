import { useEffect, useState } from 'react'
import type { HighlighterCore, ThemedToken } from 'shiki/core'
import { useTheme, type ResolvedTheme } from '../models/theme/theme-store.js'

// 按 shadcn 的按需高亮方案，只在遇到已知语言的代码围栏时加载对应语法。
const languages = {
  bash: () => import('shiki/langs/shellscript.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
}

type Language = keyof typeof languages

const aliases: Readonly<Partial<Record<string, Language>>> = {
  js: 'javascript', md: 'markdown', ps1: 'powershell', py: 'python', rs: 'rust',
  sh: 'bash', shell: 'bash', shellscript: 'bash', ts: 'typescript', yml: 'yaml', zsh: 'bash',
}

const SHIKI_THEMES: Record<ResolvedTheme, string> = {
  light: 'github-light',
  dark: 'github-dark-default',
}

/** 有界 LRU 缓存上限，既让屏外代码块重挂载同步命中零闪烁，又防止长会话常驻海量 token 对象。 */
const MAX_CACHE_ENTRIES = 160
const MAX_CACHE_COST = 40_000
const MAX_CACHEABLE_CODE_LENGTH = 32 * 1024
const CHARS_PER_COST_UNIT = 64

interface CachedHighlight {
  readonly cost: number
  readonly lines: ThemedToken[][]
}

let highlighter: Promise<HighlighterCore> | undefined
const loadedLanguages = new Map<Language, Promise<HighlighterCore>>()
const highlightCache = new Map<string, CachedHighlight>()
let highlightCacheCost = 0

function makeCacheKey(grammar: Language, theme: ResolvedTheme, code: string): string {
  return `${grammar}:${theme}\n${code}`
}

function estimateHighlightCost(code: string, lines: readonly ThemedToken[][]): number {
  let cost = lines.length + Math.ceil(code.length / CHARS_PER_COST_UNIT)
  for (const row of lines) cost += row.length
  return cost
}

/** 读取并刷新高亮结果 LRU 热度；命中可直接同步渲染。 */
export function readCachedHighlight(key: string): ThemedToken[][] | undefined {
  const entry = highlightCache.get(key)
  if (!entry) return undefined
  highlightCache.delete(key)
  highlightCache.set(key, entry)
  return entry.lines
}

/** 写入有界 LRU 高亮缓存；超大代码块跳过缓存，超出条目数或 token 成本上限时按最久未用淘汰。 */
export function writeCachedHighlight(key: string, code: string, lines: ThemedToken[][]): void {
  if (code.length > MAX_CACHEABLE_CODE_LENGTH) return
  const previous = highlightCache.get(key)
  if (previous) {
    highlightCache.delete(key)
    highlightCacheCost -= previous.cost
  }
  const cost = estimateHighlightCost(code, lines)
  if (cost > MAX_CACHE_COST) return
  highlightCache.set(key, { cost, lines })
  highlightCacheCost += cost
  while (
    (highlightCacheCost > MAX_CACHE_COST || highlightCache.size > MAX_CACHE_ENTRIES) &&
    highlightCache.size > 1
  ) {
    const oldestKey = highlightCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = highlightCache.get(oldestKey)
    highlightCache.delete(oldestKey)
    if (oldest) highlightCacheCost -= oldest.cost
  }
}

/** 清空模块级高亮 LRU 缓存，供单测隔离用例状态。 */
export function clearHighlightCache(): void {
  highlightCache.clear()
  highlightCacheCost = 0
}

function loadHighlighter(language: Language): Promise<HighlighterCore> {
  highlighter ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')])
    .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) => createHighlighterCore({
      engine: createJavaScriptRegexEngine({ forgiving: true }),
      themes: [
        import('shiki/themes/github-light.mjs'),
        import('shiki/themes/github-dark-default.mjs'),
      ],
      langs: [],
    }))
    .catch((cause: unknown) => { highlighter = undefined; throw cause })

  let loading = loadedLanguages.get(language)
  if (!loading) {
    loading = Promise.all([highlighter, languages[language]()]).then(async ([engine, grammar]) => {
      await engine.loadLanguage(grammar)
      return engine
    }).catch((cause: unknown) => { loadedLanguages.delete(language); throw cause })
    loadedLanguages.set(language, loading)
  }
  return loading
}

/** 等待围栏闭合后按语言与当前明暗主题异步高亮；优先同步命中 LRU 缓存，过长或不支持的源码保留纯文本。 */
export function useHighlightedCode(code: string, language?: string): ThemedToken[][] | undefined {
  const { resolvedTheme } = useTheme()
  const name = language?.toLowerCase() ?? ''
  const grammar = Object.hasOwn(languages, name) ? name as Language : Object.hasOwn(aliases, name) ? aliases[name] : undefined
  const enabled = grammar !== undefined && code.length <= 64 * 1024
  const cacheKey = enabled && grammar ? makeCacheKey(grammar, resolvedTheme, code) : null
  const cached = cacheKey ? readCachedHighlight(cacheKey) : undefined
  const [result, setResult] = useState<{ code: string; grammar: Language; theme: ResolvedTheme; lines: ThemedToken[][] }>()

  useEffect(() => {
    if (!enabled || !grammar || !cacheKey || cached) return
    let active = true
    void loadHighlighter(grammar).then((engine) => {
      if (!active) return
      const existing = readCachedHighlight(cacheKey)
      if (existing) {
        setResult({ code, grammar, theme: resolvedTheme, lines: existing })
        return
      }
      const { tokens } = engine.codeToTokens(code, {
        lang: grammar === 'bash' ? 'shellscript' : grammar,
        theme: SHIKI_THEMES[resolvedTheme],
      })
      // 分词结果必须与原文逐字一致，选区也要保留空格与换行。
      if (tokens.map((line) => line.map((token) => token.content).join('')).join('\n') === code) {
        writeCachedHighlight(cacheKey, code, tokens)
        setResult({ code, grammar, theme: resolvedTheme, lines: tokens })
      }
    }).catch(() => {
      // 语法加载或解析失败时由代码块继续显示原文。
    })
    return () => { active = false }
  }, [cacheKey, cached, code, enabled, grammar, resolvedTheme])

  if (cached) return cached
  return enabled && result?.code === code && result.grammar === grammar && result.theme === resolvedTheme ? result.lines : undefined
}

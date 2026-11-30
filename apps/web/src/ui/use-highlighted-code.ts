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

let highlighter: Promise<HighlighterCore> | undefined
const loadedLanguages = new Map<Language, Promise<HighlighterCore>>()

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

/** 等待围栏闭合后按语言与当前明暗主题异步高亮，过长或不支持的源码保留纯文本。 */
export function useHighlightedCode(code: string, language?: string): ThemedToken[][] | undefined {
  const { resolvedTheme } = useTheme()
  const name = language?.toLowerCase() ?? ''
  const grammar = Object.hasOwn(languages, name) ? name as Language : Object.hasOwn(aliases, name) ? aliases[name] : undefined
  const enabled = grammar !== undefined && code.length <= 64 * 1024
  const [result, setResult] = useState<{ code: string; grammar: Language; theme: ResolvedTheme; lines: ThemedToken[][] }>()

  useEffect(() => {
    if (!enabled || !grammar) return
    let active = true
    void loadHighlighter(grammar).then((engine) => {
      if (!active) return
      const { tokens } = engine.codeToTokens(code, {
        lang: grammar === 'bash' ? 'shellscript' : grammar,
        theme: SHIKI_THEMES[resolvedTheme],
      })
      // 分词结果必须与原文逐字一致，选区也要保留空格与换行。
      if (tokens.map((line) => line.map((token) => token.content).join('')).join('\n') === code) {
        setResult({ code, grammar, theme: resolvedTheme, lines: tokens })
      }
    }).catch(() => {
      // 语法加载或解析失败时由代码块继续显示原文。
    })
    return () => { active = false }
  }, [code, enabled, grammar, resolvedTheme])

  return enabled && result?.code === code && result.grammar === grammar && result.theme === resolvedTheme ? result.lines : undefined
}

import { useEffect, useRef } from 'react'
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { tags } from '@lezer/highlight'
import { useTheme, type ResolvedTheme } from '../../models/theme/theme-store.js'

export interface CodeMirrorEditorProps {
  /** 文件名或路径，用于按后缀动态加载语法高亮语言包。 */
  filePath: string
  /** 当前文档正文；配合 docVersion 在刷新/重载时重置编辑器状态。 */
  value: string
  /** 递增时重置编辑器文档与撤销栈（用于首次加载、刷新或放弃草稿）。 */
  docVersion: number
  /** 只读模式；为 true 时禁止编辑但保留选区、搜索与折叠。 */
  readOnly?: boolean
  /** 是否开启自动折行。 */
  wordWrap?: boolean
  /** 可选目标行号（1-based）；面板激活时自动滚入居中位置。 */
  line?: number
  /** 所在标签是否处于可见激活态。 */
  isActive?: boolean
  /** 正文变更回调。 */
  onChange: (nextValue: string) => void
  /** Cmd/Ctrl+S 快捷保存回调。 */
  onSave?: () => void
}

type LanguageLoader = () => Promise<Extension>

const LANGUAGE_LOADERS: Readonly<Record<string, LanguageLoader>> = {
  js: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: false }),
  mjs: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: false }),
  cjs: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: false }),
  jsx: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: true }),
  ts: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  mts: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  cts: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  tsx: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true }),
  json: async () => (await import('@codemirror/lang-json')).json(),
  jsonc: async () => (await import('@codemirror/lang-json')).json(),
  md: async () => (await import('@codemirror/lang-markdown')).markdown(),
  markdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  mdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  mdx: async () => (await import('@codemirror/lang-markdown')).markdown(),
  css: async () => (await import('@codemirror/lang-css')).css(),
  scss: async () => (await import('@codemirror/lang-css')).css(),
  html: async () => (await import('@codemirror/lang-html')).html(),
  htm: async () => (await import('@codemirror/lang-html')).html(),
  svg: async () => (await import('@codemirror/lang-xml')).xml(),
  xml: async () => (await import('@codemirror/lang-xml')).xml(),
  py: async () => (await import('@codemirror/lang-python')).python(),
  sql: async () => (await import('@codemirror/lang-sql')).sql(),
  yml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  rs: async () => (await import('@codemirror/lang-rust')).rust(),
  go: async () => (await import('@codemirror/lang-go')).go(),
}

function getFileExtension(filePath: string): string {
  const name = filePath.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

const LIGHT_HIGHLIGHT = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: '#cf222e' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: '#0a3069' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.variableName)], color: '#0550ae' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: '#6e7781', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#8250df' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: '#953800' },
  { tag: [tags.propertyName, tags.attributeName], color: '#0550ae' },
  { tag: [tags.tagName], color: '#116329' },
  { tag: [tags.heading], color: '#0550ae', fontWeight: '600' },
  { tag: [tags.link, tags.url], color: '#0969da', textDecoration: 'underline' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strong], fontWeight: '600' },
  { tag: [tags.invalid], color: '#cf222e', textDecoration: 'underline wavy' },
])

const DARK_HIGHLIGHT = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: '#ff7b72' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: '#a5d6ff' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.variableName)], color: '#79c0ff' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: '#8b949e', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#d2a8ff' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: '#ffa657' },
  { tag: [tags.propertyName, tags.attributeName], color: '#79c0ff' },
  { tag: [tags.tagName], color: '#7ee787' },
  { tag: [tags.heading], color: '#79c0ff', fontWeight: '600' },
  { tag: [tags.link, tags.url], color: '#58a6ff', textDecoration: 'underline' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strong], fontWeight: '600' },
  { tag: [tags.invalid], color: '#f85149', textDecoration: 'underline wavy' },
])

function createKeikoTheme(resolvedTheme: ResolvedTheme): Extension {
  const isDark = resolvedTheme === 'dark'
  return [
    EditorView.theme(
      {
        '&': {
          height: '100%',
          backgroundColor: 'var(--card)',
          color: 'var(--foreground)',
          fontSize: '12.5px',
          fontFamily: 'var(--font-mono)',
        },
        '&.cm-focused': {
          outline: 'none',
        },
        '.cm-scroller': {
          overflow: 'auto',
          fontFamily: 'var(--font-mono)',
          lineHeight: '1.65',
        },
        '.cm-content': {
          padding: '10px 0',
          caretColor: 'var(--foreground)',
        },
        '.cm-line': {
          padding: '0 14px 0 8px',
        },
        '.cm-gutters': {
          backgroundColor: 'var(--code-background)',
          color: 'var(--muted-foreground)',
          borderRight: '1px solid var(--border)',
          fontSize: '11.5px',
          userSelect: 'none',
        },
        '.cm-gutterElement': {
          padding: '0 8px 0 10px',
        },
        '.cm-activeLineGutter': {
          backgroundColor: 'var(--secondary)',
          color: 'var(--foreground)',
        },
        '.cm-activeLine': {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 19, 26, 0.035)',
        },
        '.cm-selectionBackground, ::selection': {
          backgroundColor: isDark ? 'rgba(56, 189, 248, 0.24) !important' : 'rgba(14, 165, 183, 0.2) !important',
        },
        '.cm-selectionMatch': {
          backgroundColor: isDark ? 'rgba(56, 189, 248, 0.14)' : 'rgba(14, 165, 183, 0.12)',
        },
        '.cm-cursor, .cm-dropCursor': {
          borderLeftColor: 'var(--foreground)',
        },
        '.cm-panels': {
          backgroundColor: 'var(--secondary)',
          color: 'var(--foreground)',
          borderBottom: '1px solid var(--border)',
          borderTop: '1px solid var(--border)',
          fontFamily: 'var(--font-sans)',
          fontSize: '12px',
        },
        '.cm-search': {
          padding: '6px 10px',
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px',
          alignItems: 'center',
        },
        '.cm-search input, .cm-search button': {
          borderRadius: '6px',
          border: '1px solid var(--input)',
          backgroundColor: 'var(--card)',
          color: 'var(--foreground)',
          fontSize: '12px',
          padding: '2px 8px',
        },
        '.cm-search button:hover': {
          backgroundColor: 'var(--accent)',
        },
        '.cm-matchingBracket': {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 19, 26, 0.1)',
          outline: '1px solid var(--border-strong)',
        },
      },
      { dark: isDark },
    ),
    syntaxHighlighting(isDark ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
  ]
}

/**
 * 基于 CodeMirror 6 的轻量代码与文本编辑器。
 * 支持按文件扩展名动态加载语言语法、实时跟随 Keiko 明暗主题、页内查找替换与 Cmd/Ctrl+S 快捷保存。
 */
export function CodeMirrorEditor({
  filePath,
  value,
  docVersion,
  readOnly = false,
  wordWrap = false,
  line,
  isActive = true,
  onChange,
  onSave,
}: CodeMirrorEditorProps) {
  const { resolvedTheme } = useTheme()
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  onChangeRef.current = onChange
  onSaveRef.current = onSave

  const compartmentsRef = useRef<{
    theme: Compartment
    language: Compartment
    wrap: Compartment
    readOnly: Compartment
  } | null>(null)
  if (!compartmentsRef.current) {
    compartmentsRef.current = {
      theme: new Compartment(),
      language: new Compartment(),
      wrap: new Compartment(),
      readOnly: new Compartment(),
    }
  }
  const latestLanguageRef = useRef<Extension>([])
  const lastDocVersionRef = useRef(docVersion)
  const prevReadOnlyRef = useRef(readOnly)

  const buildExtensions = (): Extension[] => {
    const compartments = compartmentsRef.current!
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      rectangularSelection(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      Prec.highest(
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              if (!onSaveRef.current) return false
              onSaveRef.current()
              return true
            },
          },
        ]),
      ),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab,
      ]),
      compartments.theme.of(createKeikoTheme(resolvedTheme)),
      compartments.language.of(latestLanguageRef.current),
      compartments.wrap.of(wordWrap ? EditorView.lineWrapping : []),
      compartments.readOnly.of([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current(update.state.doc.toString())
        }
      }),
    ]
  }

  // 挂载编辑器实例；卸载时释放 DOM 与事件监听。
  useEffect(() => {
    const parent = containerRef.current
    if (!parent) return
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: value, extensions: buildExtensions() }),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 实例仅随容器生命周期创建，文档与配置更新由下方独立 effect 驱动。
  }, [])

  // 文档重载（手动刷新、冲突重新加载）时整体重建 State 以清空旧撤销栈。
  useEffect(() => {
    const view = viewRef.current
    if (!view || lastDocVersionRef.current === docVersion) return
    lastDocVersionRef.current = docVersion
    view.setState(EditorState.create({ doc: value, extensions: buildExtensions() }))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在 docVersion 显式变化时重建文档状态，避免用户输入期间覆盖光标。
  }, [docVersion])

  // 明暗主题切换时即时重配样式与高亮。
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartmentsRef.current!.theme.reconfigure(createKeikoTheme(resolvedTheme)),
    })
  }, [resolvedTheme])

  // 折行偏好切换时即时生效。
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartmentsRef.current!.wrap.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    })
  }, [wordWrap])

  // 只读状态切换时即时生效；从只读切入编辑态时自动聚焦编辑器。
  useEffect(() => {
    const view = viewRef.current
    const wasReadOnly = prevReadOnlyRef.current
    prevReadOnlyRef.current = readOnly
    if (!view) return
    view.dispatch({
      effects: compartmentsRef.current!.readOnly.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    })
    if (wasReadOnly && !readOnly) {
      view.focus()
    }
  }, [readOnly])

  // 按文件后缀懒加载语法高亮扩展，避免首屏打包全部语言包。
  useEffect(() => {
    let active = true
    const extension = getFileExtension(filePath)
    const loader = LANGUAGE_LOADERS[extension]
    if (!loader) {
      latestLanguageRef.current = []
      viewRef.current?.dispatch({ effects: compartmentsRef.current!.language.reconfigure([]) })
      return
    }
    void loader()
      .then((languageExtension) => {
        if (!active) return
        latestLanguageRef.current = languageExtension
        viewRef.current?.dispatch({
          effects: compartmentsRef.current!.language.reconfigure(languageExtension),
        })
      })
      .catch(() => {
        if (!active) return
        latestLanguageRef.current = []
        viewRef.current?.dispatch({ effects: compartmentsRef.current!.language.reconfigure([]) })
      })
    return () => { active = false }
  }, [filePath])

  // 目标行号定位：仅当标签激活且行号落在文档有效范围内时滚动居中。
  useEffect(() => {
    const view = viewRef.current
    if (!view || !isActive || !line || line < 1) return
    const targetLineNumber = Math.min(line, view.state.doc.lines)
    const lineInfo = view.state.doc.line(targetLineNumber)
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    })
  }, [line, isActive, docVersion])

  return <div ref={containerRef} className="h-full min-h-0 w-full overflow-hidden" aria-label="代码编辑器" />
}

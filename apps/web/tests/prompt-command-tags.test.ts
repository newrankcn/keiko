import { describe, expect, it } from 'vitest'
import { EditorState, type Transaction } from '@codemirror/state'
import { history, redo, undo } from '@codemirror/commands'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { findCommand, promptTagRules, promptTags, tagTransaction } from '../src/features/conversation/prompt-tags.js'
import { UserInputText } from '../src/features/conversation/UserInputText.js'

function atCursor(marked: string) {
  const cursor = marked.indexOf('|')
  return { input: marked.replace('|', ''), cursor }
}

function editing(input: string) {
  let state = EditorState.create({ doc: input, extensions: [history(), promptTagRules] })
  const apply = (tr: Transaction) => { state = tr.state }
  return { get state() { return state }, apply, undo: () => undo({ state, dispatch: apply }), redo: () => redo({ state, dispatch: apply }) }
}

describe('行内命令输入', () => {
  it.each(['/|', '排查 /pl|an', '第一行\n/|第二行', '🧪\t/skill:|技能'])('开头和空白后识别光标前的搜索词：%s', (marked) => {
    const { input, cursor } = atCursor(marked)
    const from = input.lastIndexOf('/', cursor - 1)
    expect(findCommand(input, cursor, cursor, [])).toMatchObject({ start: from, end: cursor, query: input.slice(from + 1, cursor) })
  })

  it.each(['内容/|', 'src/app|.ts', 'https://example.com|', '//|', '读 /usr|/bin', '/|tmp/path'])('不将路径和网址认成命令：%s', (marked) => {
    const { input, cursor } = atCursor(marked)
    expect(findCommand(input, cursor, cursor, [])).toBeNull()
  })

  it('选区或标签内部不搜索，紧接标签可输入新命令', () => {
    const tags = [{ start: 0, end: 5 }]
    expect(findCommand('/plan /pl', 6, 9, tags)).toBeNull()
    expect(findCommand('/plan /pl', 2, 2, tags)).toBeNull()
    expect(findCommand('/plan/pl', 8, 8, tags)).toMatchObject({ start: 5, end: 8, query: 'pl' })
  })

  it('一次替换光标前的范围；右侧正文、旧标签、换行和缩进保持原样', () => {
    const editor = editing('排查 /pl登录失败\n  日志')
    editor.apply(tagTransaction(editor.state, 3, 6, '/plan', '计划说明')!)
    expect(editor.state.doc.toString()).toBe('排查 /plan登录失败\n  日志')
    expect(editor.state.selection.main.head).toBe(8)
    const tag = editor.state.field(promptTags)[0]!
    expect(tag).toEqual({ start: 3, end: 8, description: '计划说明' })
    editor.apply(tagTransaction(editor.state, 8, 8, '/plan')!)
    expect(editor.state.field(promptTags)).toMatchObject([tag, { start: 8, end: 13 }])
    expect(editor.state.doc.toString()).toBe('排查 /plan/plan登录失败\n  日志')
    expect(editor.undo()).toBe(true)
    expect(editor.state.field(promptTags)).toEqual([tag])
    expect(editor.redo()).toBe(true)
    expect(editor.state.field(promptTags)).toHaveLength(2)
  })

  it('保留 /pl 后紧贴光标的 an，纯文本粘贴不生成标签', () => {
    const editor = editing('/plan')
    editor.apply(tagTransaction(editor.state, 0, 3, '/plan')!)
    expect(editor.state.doc.toString()).toBe('/planan')
    editor.apply(editor.state.update({ changes: { from: 7, insert: ' /skill:copy' }, userEvent: 'input.paste' }))
    expect(editor.state.doc.toString()).toBe('/planan /skill:copy')
    expect(editor.state.field(promptTags)).toMatchObject([{ start: 0, end: 5 }])
  })

  it('拒绝拆标签、校正选区，整枚删除后可以撤销', () => {
    const editor = editing('')
    editor.apply(tagTransaction(editor.state, 0, 0, '/plan')!)
    editor.apply(editor.state.update({ selection: { anchor: 0, head: 3 } }))
    expect(editor.state.selection.main.head).toBe(5)
    editor.apply(editor.state.update({ changes: { from: 2, to: 4 }, userEvent: 'delete.selection' }))
    expect(editor.state.doc.toString()).toBe('/plan')
    editor.apply(editor.state.update({ changes: { from: 0, to: 5 }, userEvent: 'delete.selection' }))
    expect(editor.state.field(promptTags)).toEqual([])
    expect(editor.undo()).toBe(true)
    expect(editor.state.doc.toString()).toBe('/plan')
    expect(editor.state.field(promptTags)).toMatchObject([{ start: 0, end: 5 }])
  })

  it('乐观气泡和历史消息可在原位渲染，未标注的同名文字仍是普通文本', () => {
    const markup = renderToStaticMarkup(createElement(UserInputText, {
      input: '排查 /plan 登录 /plan 失败 /skill:demo', commandSpans: [{ start: 3, end: 8 }, { start: 21, end: 32 }],
    }))
    expect(markup.match(/role="img"/g)).toHaveLength(2)
    expect(markup).toContain(' 登录 /plan 失败 ')
    expect(markup.indexOf('内部指令 plan')).toBeLessThan(markup.indexOf('技能 demo'))
  })
})

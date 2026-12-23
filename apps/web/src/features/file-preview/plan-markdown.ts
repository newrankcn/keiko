/**
 * 检查 Markdown 正文首个非空块是否为一级标题（ATX `# ` 或 Setext `===`）。
 * 用于避免计划预览面板在正文已有主标题时重复渲染外层标题。
 */
export function hasLeadingMarkdownH1(markdown: string): boolean {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/)
  let index = 0
  while (index < lines.length && !lines[index]!.trim()) index += 1
  if (index >= lines.length) return false

  const first = lines[index]!
  if (/^[ ]{0,3}#(?:[ \t]+|$)/.test(first)) return true

  const second = lines[index + 1]
  if (
    second !== undefined &&
    !/^[ ]{0,3}(?:```|~~~|>|#{1,6}(?:[ \t]|$)|[-*+][ \t]|\d+\.[ \t])/.test(first) &&
    /^[ ]{0,3}=+[ \t]*$/.test(second)
  ) {
    return true
  }
  return false
}

/** Markdown 本地链接中已解码的路径与可选源码行号。 */
export interface LocalFileLink {
  path: string
  line?: number
}

/** 供标签去重与读取共用的目标；相对链接固定读取根，并用根内路径请求 Gateway。 */
export interface LocalFileTarget extends LocalFileLink {
  root?: string
  readRelative?: true
}

const DRIVE_PATH = /^[A-Za-z]:[\\/]/
const URI_SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:/
const HOME_PATH = /^~(?:[\\/]|$)/

/** 从本地文件链接提取路径与可选行号；外部 URL、页内锚点及未知协议不进入文件预览。 */
export function parseLocalFileLink(href: string): LocalFileLink | null {
  let value = href.trim()
  if (!value || value.startsWith('#') || value.startsWith('//') || /[\u0000-\u001f\u007f]/.test(value)) return null
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value)
      if (url.hostname && url.hostname !== 'localhost') return null
      value = url.pathname + url.hash
      if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1)
    } catch { return null }
  } else if (URI_SCHEME.test(value) && !DRIVE_PATH.test(value)) return null
  const hash = value.indexOf('#')
  const fragment = hash >= 0 ? value.slice(hash + 1) : ''
  if (hash >= 0) value = value.slice(0, hash)
  value = value.split('?')[0]!
  let decoded: string
  try { decoded = decodeURIComponent(value) } catch { return null }
  const suffix = /:(\d+)(?::\d+)?$/.exec(decoded)
  const line = Number(/^L(\d+)(?:-L?\d+)?$/i.exec(fragment)?.[1] ?? suffix?.[1])
  if (suffix) decoded = decoded.slice(0, suffix.index)
  if (!decoded || /[\u0000-\u001f\u007f]/.test(decoded)) return null
  return { path: decoded, ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) }
}

/**
 * 以会话工作目录或已读文档的父目录解析相对链接，绝对路径沿用原入口。
 * 只在文档内保留原有的根内父目录导航；不猜测根目录，也不让相对链接变成绝对或家目录链接。
 */
export function resolveLocalFileTarget(
  link: LocalFileLink,
  root: string | null,
  documentRelativePath?: string,
): LocalFileTarget | { error: string } {
  const inDocument = documentRelativePath !== undefined
  if (link.path.startsWith('/') || DRIVE_PATH.test(link.path) ||
      (!inDocument && (link.path.startsWith('\\') || HOME_PATH.test(link.path)))) return link

  const path = link.path.replaceAll('\\', '/')
  const relative = path.replace(/^(?:\.\/)+/, '')
  const invalid = { error: '文件链接不是有效的相对路径。' }
  if (!relative || relative.startsWith('/') ||
      (relative !== path && (URI_SCHEME.test(relative) || HOME_PATH.test(relative)))) return invalid
  if (!root || !(root.startsWith('/') || root.startsWith('\\\\') || DRIVE_PATH.test(root))) {
    return { error: '当前未指定工作目录，无法打开相对文件链接。' }
  }

  const segments = documentRelativePath?.split('/').slice(0, -1) ?? []
  for (const part of relative.replace(/\/+$/, '').split('/')) {
    if (part && part !== '.' && part !== '..') {
      segments.push(part)
    } else if (!inDocument) {
      return invalid
    } else if (part === '..' && segments.pop() === undefined) {
      return { error: '文件链接超出当前根目录。' }
    }
  }
  const target = segments.join('/')
  if (!target || target !== target.trimEnd() ||
      (!inDocument && target !== target.trimStart()) || /^[A-Za-z]:/.test(target)) return invalid
  return { ...link, path: `${root.replace(/[\\/]+$/, '')}/${target}`, root, readRelative: true }
}

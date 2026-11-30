/** 从本地文件链接提取路径与可选行号；外部 URL、页内锚点及未知协议不进入文件预览。 */
export function parseLocalFileLink(href: string): { path: string; line?: number } | null {
  let value = href.trim()
  if (!value || value.startsWith('#') || value.startsWith('//') || /[\u0000-\u001f\u007f]/.test(value)) return null
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value)
      if (url.hostname && url.hostname !== 'localhost') return null
      value = url.pathname + url.hash
      if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1)
    } catch { return null }
  } else if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null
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

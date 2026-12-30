/** 已提交的会话受管文件引用；URI 是定位符，不是授权或物理路径。 */
export type FileRef = {
  kind: 'file'
  version: 1
  path: string
  byteSize: number
  summary?: Record<string, string | number | string[]>
}

/** 文件交付在直调与 Code Mode 中的公共投影；容器路径只供沙盒 Python 使用。 */
export interface SessionFileDelivery {
  fileRef: FileRef
  text?: string
  virtualPath?: string
}

/** 读取不可变 UTF-8 文件的有界文本窗口；列为行内 UTF-16 偏移。 */
export interface SessionFileReadRange {
  offset?: number
  column?: number
  limit?: number
}

/** 文本不添加行号或分隔符；顺序拼接各页可还原原件。 */
export interface SessionFileExcerpt {
  text: string
  next: { offset: number; column: number } | null
}

const SESSION_FILE_URI = /^session-file:\/(fil_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u

/** 仅用于路由；畸形但属于保留 scheme 的输入也不得交给宿主路径处理。 */
export function isSessionFileTarget(path: unknown): boolean {
  return typeof path === 'string' && /^session-file:/iu.test(path.trimStart())
}

/** 仅接受协议的规范字面值，不通过 URL 解析器解码或归一化。 */
export function parseSessionFilePath(path: string): string | undefined {
  const match = SESSION_FILE_URI.exec(path)
  return match?.[0] === path ? match[1] : undefined
}

/** 由受信存储标识生成稳定引用，禁止把调用来源或文件名编码进 URI。 */
export function createSessionFileRef(fileId: string, byteSize: number): FileRef {
  const path = `session-file:/${fileId}`
  if (!parseSessionFilePath(path) || !Number.isSafeInteger(byteSize) || byteSize < 1) {
    throw new Error('Invalid managed session file identity')
  }
  return { kind: 'file', version: 1, path, byteSize }
}

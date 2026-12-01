import type { FastifyReply, FastifyRequest } from 'fastify'

/**
 * 解析标准 RFC 9110 `If-Match` 强 ETag。
 * 拒绝通配符 `*`、弱 ETag（`W/`）、多值列表与控制字符，避免绕过乐观锁校验。
 * 默认开启强校验，缺失 `If-Match` 时抛出 `PRECONDITION_REQUIRED`（HTTP 428）；
 * 仅对允许不带版本前置条件的删除入口（如未打开文件或目录删除）显式传 `required = false`。
 * @param request Fastify 请求对象
 * @param required 是否强制要求携带 `If-Match`，默认为 `true`
 * @returns 解包引号后的强 ETag 修订令牌；仅当 `required = false` 且未携带头时返回 `undefined`
 * @throws INVALID_ARGUMENTS 当 `If-Match` 头格式非法
 * @throws PRECONDITION_REQUIRED 当 `required = true` 且请求未携带 `If-Match`
 */
export function parseIfMatch(request: FastifyRequest): string
export function parseIfMatch(request: FastifyRequest, required: true): string
export function parseIfMatch(request: FastifyRequest, required: false): string | undefined
export function parseIfMatch(request: FastifyRequest, required = true): string | undefined {
  const raw = request.headers['if-match']
  if (raw === undefined) {
    if (required) throw preconditionRequired()
    return undefined
  }
  return parseStrongEntityTag(raw, 'If-Match')
}

/**
 * 解析文档写入前置条件（专用于支持“仅当不存在时创建”的文档 PUT 接口）：
 * - `If-None-Match: *` → 返回 `null`（仅当目标文档不存在时允许新建）
 * - `If-Match: "<rev>"` → 返回 `<rev>`（按精确版本更新）
 * @param request Fastify 请求对象
 * @returns `null` 表示独占新建，非空字符串表示期望修订令牌
 * @throws INVALID_ARGUMENTS 当同时携带冲突条件头或格式非法
 * @throws PRECONDITION_REQUIRED 当同时缺失 `If-Match` 与 `If-None-Match`
 */
export function resolveDocumentPrecondition(request: FastifyRequest): string | null {
  const hasIfMatch = request.headers['if-match'] !== undefined
  const rawIfNoneMatch = request.headers['if-none-match']
  const hasIfNoneMatch = rawIfNoneMatch !== undefined
  if (hasIfMatch && hasIfNoneMatch) {
    throw invalidCondition('不能同时提供 If-Match 与 If-None-Match')
  }
  if (hasIfNoneMatch) {
    if (typeof rawIfNoneMatch !== 'string' || rawIfNoneMatch.trim() !== '*') {
      throw invalidCondition('If-None-Match 仅支持通配符 * 用于新建文档')
    }
    return null
  }
  if (hasIfMatch) {
    return parseStrongEntityTag(request.headers['if-match'], 'If-Match')
  }
  throw preconditionRequired()
}

/**
 * 为单资源响应设置标准强 ETag 响应头。
 * 空值或 null 时跳过，不输出无效引号。
 */
export function setEntityTag(reply: FastifyReply, revision: string | number | null | undefined): void {
  if (revision === undefined || revision === null || revision === '') return
  reply.header('ETag', `"${String(revision)}"`)
}

/**
 * 构造携带最新服务端修订令牌的通用乐观锁冲突异常（HTTP 409 / code 50009）。
 */
export function resourceVersionConflict(message: string, currentRevision?: string | number): Error & {
  code: string
  currentRevision?: string
} {
  return Object.assign(new Error(message), {
    code: 'RESOURCE_VERSION_CONFLICT',
    ...(currentRevision !== undefined ? { currentRevision: String(currentRevision) } : {}),
  })
}

/**
 * 将 SQLite 整型版本号字符串解析为正整数；非法格式统一返回 null 以便上层判为版本不匹配或参数错误。
 */
export function parsePositiveVersion(revision: string): number | null {
  if (!/^[1-9]\d*$/.test(revision)) return null
  const value = Number(revision)
  return Number.isSafeInteger(value) && value >= 1 ? value : null
}

function parseStrongEntityTag(raw: unknown, headerName: string): string {
  if (typeof raw !== 'string') throw invalidCondition(`${headerName} 必须为单个强 ETag 字符串`)
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '*' || trimmed.startsWith('W/') || trimmed.startsWith('w/') || trimmed.includes(',')) {
    throw invalidCondition(`${headerName} 必须为单个强 ETag，不支持 * 或弱 ETag`)
  }
  const unwrapped = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed
  if (!unwrapped || unwrapped.length > 256 || /["\r\n\u0000-\u001f\u007f]/.test(unwrapped)) {
    throw invalidCondition(`${headerName} 值格式不合法`)
  }
  return unwrapped
}

function preconditionRequired(): Error & { code: string } {
  return Object.assign(new Error('本次写入缺少 If-Match 版本标识，请刷新后重试'), {
    code: 'PRECONDITION_REQUIRED',
  })
}

function invalidCondition(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}

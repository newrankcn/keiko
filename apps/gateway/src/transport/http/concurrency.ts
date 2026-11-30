import type { FastifyReply, FastifyRequest } from 'fastify'

/**
 * 全局 HTTP 条件写入强校验开关。
 * - false（过渡期）：携带 If-Match 时严格校验，未携带暂放行以兼容尚未升级的外部插件；
 * - true（收紧期）：所有受控 HTTP 写/删缺失 If-Match 统一返回 428 PRECONDITION_REQUIRED。
 */
export const REQUIRE_IF_MATCH_PRECONDITION = false

/**
 * 既有模块旧版 Body/Query 版本字段兼容回退开关。
 * 过渡期优先读取 If-Match，未提供时兼容回退至历史 expectedRevision / expectedVersion；
 * 待插件全部切换为 If-Match 后改为 false 即可彻底收敛。
 */
export const ALLOW_LEGACY_REVISION_FALLBACK = true

/**
 * 解析标准 RFC 9110 `If-Match` 强 ETag。
 * 拒绝通配符 `*`、弱 ETag（`W/`）、多值列表与控制字符，避免绕过乐观锁校验。
 * @throws INVALID_ARGUMENTS 当 If-Match 头格式非法
 * @throws PRECONDITION_REQUIRED 当开启强校验且请求未携带 If-Match
 */
export function parseIfMatch(
  request: FastifyRequest,
  required: boolean = REQUIRE_IF_MATCH_PRECONDITION,
): string | undefined {
  const raw = request.headers['if-match']
  if (raw === undefined) {
    if (required) throw preconditionRequired()
    return undefined
  }
  return parseStrongEntityTag(raw, 'If-Match')
}

/**
 * 统一解析写/删请求的期望修订号：优先读取 `If-Match`，过渡期允许回退读取历史 Body/Query 字段。
 * 若请求同时携带 `If-Match` 与历史字段且值不一致，立即拒绝以防止调用方歧义。
 * @throws INVALID_ARGUMENTS 当头格式非法或双字段值冲突
 * @throws PRECONDITION_REQUIRED 当开启强校验且未提供任何有效版本标识
 */
export function resolveIfMatch(
  request: FastifyRequest,
  legacy?: string | number,
  required: boolean = REQUIRE_IF_MATCH_PRECONDITION,
): string | undefined {
  const headerValue = parseIfMatch(request, false)
  const legacyValue = normalizeLegacyRevision(legacy)
  if (headerValue !== undefined && legacyValue !== undefined && headerValue !== legacyValue) {
    throw invalidCondition('If-Match 与请求中的旧版修订字段不一致')
  }
  if (headerValue !== undefined) return headerValue
  if (ALLOW_LEGACY_REVISION_FALLBACK && legacyValue !== undefined) return legacyValue
  if (required) throw preconditionRequired()
  return undefined
}

/**
 * 解析文档写入前置条件（专用于支持“仅当不存在时创建”的文档 PUT 接口）：
 * - `If-None-Match: *` → 返回 `null`（仅当目标文档不存在时允许新建）
 * - `If-Match: "<rev>"` → 返回 `<rev>`（按精确版本更新）
 * - 过渡期未携带条件头时，兼容回退读取历史 `expectedRevision`（含 `null` 或哈希字符串）
 * @throws INVALID_ARGUMENTS 当同时携带冲突条件头或格式非法
 * @throws PRECONDITION_REQUIRED 当开启强校验且缺少条件头
 */
export function resolveDocumentPrecondition(
  request: FastifyRequest,
  legacy?: string | null,
  required: boolean = REQUIRE_IF_MATCH_PRECONDITION,
): string | null | undefined {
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
    if (legacy !== undefined && legacy !== null) {
      throw invalidCondition('If-None-Match: * 与非空 expectedRevision 冲突')
    }
    return null
  }
  if (hasIfMatch) {
    const headerValue = parseStrongEntityTag(request.headers['if-match'], 'If-Match')
    if (legacy !== undefined && legacy !== headerValue) {
      throw invalidCondition('If-Match 与 expectedRevision 不一致')
    }
    return headerValue
  }
  if (ALLOW_LEGACY_REVISION_FALLBACK && legacy !== undefined) {
    if (legacy === null) return null
    const normalized = normalizeLegacyRevision(legacy)
    if (normalized !== undefined) return normalized
    throw invalidCondition('expectedRevision 格式不合法')
  }
  if (required) throw preconditionRequired()
  return undefined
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

function normalizeLegacyRevision(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined
}

function preconditionRequired(): Error & { code: string } {
  return Object.assign(new Error('本次写入缺少 If-Match 版本标识，请刷新后重试'), {
    code: 'PRECONDITION_REQUIRED',
  })
}

function invalidCondition(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}

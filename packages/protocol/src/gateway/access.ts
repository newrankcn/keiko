import type { GatewayRuntimeMetadata } from './index.js'

/** Gateway 启动监听、整体挂载路径与 Web 来源配置；手工修改后重启生效，业务接口仍使用 Bearer Token。 */
export interface GatewayAccessSettings {
  /** 显式监听端口，范围 1–65535；省略时沿用启动参数或开发／生产默认值。 */
  port?: number
  /** loopback 绑定 127.0.0.1，0.0.0.0 绑定全部 IPv4 网卡；省略时沿用启动参数或回环默认值。 */
  bind?: 'loopback' | '0.0.0.0'
  /** HTTP 整体挂载路径，默认 /；允许多级路径，重启生效，不包含协议、主机或查询参数。 */
  basePath?: string
  controlUi?: {
    /** 额外信任的 HTTP(S) 浏览器来源，精确到协议、主机与端口；省略时不追加来源。 */
    allowedOrigins?: readonly string[]
  }
  /** RBAC 与 JWT 认证配置；手工修改后重启生效。 */
  auth?: {
    /** 开启 RBAC 后是否允许 Web 端折叠切换使用 Gateway Token 登录；默认 true。 */
    allowGatewayTokenWebLogin?: boolean
    /** 用户 JWT 有效期（小时），范围 1–720，默认 168（7 天）。 */
    sessionTtlHours?: number
  }
}

/** 规范化部署前缀；省略为根路径，移除非根路径末尾的 /，非法路径抛出 TypeError。 */
export function normalizeGatewayBasePath(value: unknown): string {
  if (value === undefined || value === '/') return '/'
  if (typeof value !== 'string' || value.trim() !== value || !/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(value) ||
      value.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new TypeError('gateway.basePath must be / or an absolute path of ASCII letters, digits, ., _, ~ and -, without empty, . or .. segments')
  }
  return value.replace(/\/$/, '')
}

/** 从实际运行信息生成无末尾 / 的本机 HTTP 地址；通配监听转为回环地址，旧记录按根路径处理。 */
export function getGatewayBaseUrl(endpoint: Pick<GatewayRuntimeMetadata, 'host' | 'port' | 'basePath'>): string {
  const host = endpoint.host === '0.0.0.0' ? '127.0.0.1' : endpoint.host === '::' ? '::1' : endpoint.host
  const basePath = normalizeGatewayBasePath(endpoint.basePath)
  return `http://${host.includes(':') ? `[${host}]` : host}:${endpoint.port}${basePath === '/' ? '' : basePath}`
}

/** 规范化 HTTP(S) Origin；仅允许空路径或根路径，非法输入返回 undefined。 */
export function normalizeGatewayOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]+\/?$/i.test(value) || /[\s\\@]/u.test(value)) return undefined
  try {
    const url = new URL(value)
    if (!url.hostname || url.hostname.includes('*') || url.port === '0') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/** 严格解析启动访问配置并复制白名单；省略时返回空配置，未知字段或非法条目抛出 TypeError。 */
export function parseGatewayAccessSettings(value: unknown): GatewayAccessSettings {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('gateway must be an object')
  const settings = value as Record<string, unknown>
  for (const field of Object.keys(settings)) {
    if (field !== 'port' && field !== 'bind' && field !== 'basePath' && field !== 'controlUi' && field !== 'auth') {
      throw new TypeError(`Unknown field: gateway.${field}`)
    }
  }
  const result: GatewayAccessSettings = {}
  if (settings.basePath !== undefined) result.basePath = normalizeGatewayBasePath(settings.basePath)
  if (settings.port !== undefined) {
    if (typeof settings.port !== 'number' || !Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) {
      throw new TypeError('gateway.port must be an integer from 1 to 65535')
    }
    result.port = settings.port
  }
  if (settings.bind !== undefined) {
    if (settings.bind !== 'loopback' && settings.bind !== '0.0.0.0') throw new TypeError('gateway.bind must be "loopback" or "0.0.0.0"')
    result.bind = settings.bind
  }
  if (settings.controlUi !== undefined) {
    if (!settings.controlUi || typeof settings.controlUi !== 'object' || Array.isArray(settings.controlUi)) {
      throw new TypeError('gateway.controlUi must be an object')
    }
    const controlUi = settings.controlUi as Record<string, unknown>
    if (Object.keys(controlUi).some((field) => field !== 'allowedOrigins')) throw new TypeError('Unknown field in gateway.controlUi')
    result.controlUi = {}
    if (controlUi.allowedOrigins !== undefined) {
      if (!Array.isArray(controlUi.allowedOrigins)) throw new TypeError('gateway.controlUi.allowedOrigins must be an array')
      result.controlUi.allowedOrigins = controlUi.allowedOrigins.map((entry, index) => {
        const normalized = normalizeGatewayOrigin(entry)
        if (normalized === undefined) throw new TypeError(`Invalid gateway.controlUi.allowedOrigins[${index}]: expected an exact HTTP(S) origin`)
        return normalized
      })
    }
  }
  if (settings.auth !== undefined) {
    if (!settings.auth || typeof settings.auth !== 'object' || Array.isArray(settings.auth)) {
      throw new TypeError('gateway.auth must be an object')
    }
    const auth = settings.auth as Record<string, unknown>
    for (const field of Object.keys(auth)) {
      if (field !== 'allowGatewayTokenWebLogin' && field !== 'sessionTtlHours') {
        throw new TypeError(`Unknown field: gateway.auth.${field}`)
      }
    }
    result.auth = {}
    if (auth.allowGatewayTokenWebLogin !== undefined) {
      if (typeof auth.allowGatewayTokenWebLogin !== 'boolean') {
        throw new TypeError('gateway.auth.allowGatewayTokenWebLogin must be a boolean')
      }
      result.auth.allowGatewayTokenWebLogin = auth.allowGatewayTokenWebLogin
    }
    if (auth.sessionTtlHours !== undefined) {
      if (typeof auth.sessionTtlHours !== 'number' || !Number.isInteger(auth.sessionTtlHours) ||
          auth.sessionTtlHours < 1 || auth.sessionTtlHours > 720) {
        throw new TypeError('gateway.auth.sessionTtlHours must be an integer from 1 to 720')
      }
      result.auth.sessionTtlHours = auth.sessionTtlHours
    }
  }
  return result
}

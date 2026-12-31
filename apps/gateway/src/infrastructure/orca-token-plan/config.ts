import { getGatewayHttpError, type GatewayHttpErrorName } from '@keiko/protocol/gateway'

/** 官方公开客户端，正式、测试和开发版共用。 */
export const ORCA = {
  origin: 'https://orca.newrank.cn', issuer: 'https://orca.newrank.cn/api', clientId: '39y53jxo',
  scopes: ['packages:read', 'models:read', 'models:invoke'],
} as const
export const ORCA_PREFIX = '/v1/orca-token-plan'
export const ORCA_CALLBACK = `${ORCA_PREFIX}/oauth/callback`
export const ORCA_MODELS = `${ORCA.origin}/oapi/keiko-models`

/** 只交付协议中登记的错误，不向日志、SDK 或浏览器转发上游正文和原始异常。 */
export function orcaError(code: Extract<GatewayHttpErrorName, `ORCA_${string}`>) {
  return Object.assign(new Error(getGatewayHttpError(code).message), { code })
}

/** Orca 的 401 不是 Gateway 登录失效，不触发工作台退出。 */
export function resourceError(status: number) {
  switch (status) {
    case 400: return orcaError('ORCA_INVALID_REQUEST')
    case 401: return orcaError('ORCA_AUTH_REQUIRED')
    case 402: return orcaError('ORCA_POINTS_UNAVAILABLE')
    case 403: return orcaError('ORCA_PERMISSION_DENIED')
    case 404: return orcaError('ORCA_MODEL_UNAVAILABLE')
    case 409: return orcaError('ORCA_REQUEST_CONFLICT')
    case 413: return orcaError('ORCA_REQUEST_TOO_LARGE')
    case 429: return orcaError('ORCA_RATE_LIMITED')
    default: return orcaError('ORCA_REQUEST_FAILED')
  }
}

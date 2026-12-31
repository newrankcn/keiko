import type { ModelProviderApi } from '../gateway/index.js'
import type { OrcaModelOption } from '../gateway/orca.js'
import type { ThinkingMode } from '../domain/model.js'

/** 仅在宿主与交互运行时之间传递的可信目录项；不含 OAuth 凭据或可写地址。 */
export interface OrcaRuntimeModel extends OrcaModelOption {
  /** 仅供本次执行锁定授权，不能写入模型 ID 或随目录返回给客户端。 */
  generation: string
  api: ModelProviderApi
  baseUrl: string
  thinkingMode?: ThinkingMode
}

/** Gateway 持有凭据和实际出站权；Pi 只提供已编码的原生 JSON，不能指定请求路径或认证头。 */
export interface OrcaModelPort {
  /** 区分套餐与同名自定义提供商；不得依赖登录状态或目录是否已加载。 */
  owns(modelId: string): boolean
  /** 只从本机目录读取当前授权的路由；引用失效时不联网、不回退普通模型。 */
  lookup(modelId: string): OrcaRuntimeModel | undefined
  /** 一次逻辑调用；每个模型轮次使用独立幂等键，返回原生 SSE 或脱敏错误。 */
  invoke(model: OrcaRuntimeModel, body: string, signal: AbortSignal): Promise<Response>
}

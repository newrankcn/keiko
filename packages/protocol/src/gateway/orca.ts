import type { ModelConfigView } from './index.js'

/** 工作台只接收可选模型的展示信息和会话引用，不包含个人积分、凭据或调用地址。 */
export interface OrcaModelOption extends Pick<ModelConfigView,
  'name' | 'capabilities' | 'contextWindow' | 'maxOutputTokens' | 'thinkingLevels' | 'defaultThinkingLevel'> {
  /** 稳定的 orca-<packageId>/<modelId> 会话引用，不包含授权代次。 */
  modelId: string
  packageName: string
}

/** 单套餐的权益和只读模型；目录请求失败与成功返回空数组须区分。 */
export interface OrcaPackageView {
  packageId: string
  name: string
  expireTime: string | null
  /** 本次模型列表读取失败，models 可能仍包含同一授权下上次同步的结果。 */
  unavailable: boolean
  /** 同名自定义提供商已占用该 ID，不能将已有会话改路由到 Orca。 */
  providerConflict?: boolean
  models: OrcaModelOption[]
}

/** 仅提供商管理者可查看的实例级授权摘要。余额为所有套餐共享的精确字符串。 */
export interface OrcaStatus {
  authorization: 'disconnected' | 'authorized' | 'reauthorize'
  authorizing: boolean
  pendingRevocations: number
  pointsBalance: string | null
  syncedAt: string | null
  /** 最近一次同步失败，不代表旧目录中的模型不可调用。 */
  syncFailed: boolean
  packages: OrcaPackageView[]
}

/** 只读本机授权进度；syncing 表示凭据已保存，Gateway 正在首次同步套餐。 */
export interface OrcaFlowView {
  id: string
  status: 'waiting' | 'syncing' | 'completed' | 'cancelled' | 'expired' | 'failed'
  expiresAt: string
}

/** 浏览器只收到用户可见的短码和验证页，设备凭据及用户 Token 留在 Gateway。 */
export interface OrcaFlowStart extends OrcaFlowView {
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  proof: string
}

/** 原窗口用同一登录和短期证明取消等待；不撤销已经完成的授权。 */
export interface OrcaFlowAction { proof: string }

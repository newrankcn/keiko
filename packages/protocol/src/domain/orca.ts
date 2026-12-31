/** 套餐模型沿用 providerId/modelId，授权的轮换或替换不改变会话选择。 */
export interface OrcaModelReference {
  packageId: string
  modelId: string
}

/** 只保留符合套餐业务 ID 规则的虚拟提供商，不占用整个 orca- 前缀。 */
export function isOrcaProviderId(id: string): boolean {
  return /^orca-[0-9a-z]{8}$/.test(id)
}

/** 只拆第一个斜杠，模型名中的命名空间原样发往 Orca。 */
export function parseOrcaModelId(id: string): OrcaModelReference | undefined {
  const separator = id.indexOf('/')
  if (separator < 0 || !isOrcaProviderId(id.slice(0, separator))) return undefined
  const modelId = id.slice(separator + 1)
  if (!/^\S{1,200}$/u.test(modelId) || /[\u0000-\u001f\u007f]/u.test(modelId)) return undefined
  return { packageId: id.slice('orca-'.length, separator), modelId }
}

/** 仅识别引用格式；已有同名自定义提供商的归属由宿主判断。 */
export function isOrcaModelId(id: string | null | undefined): id is `orca-${string}/${string}` {
  return typeof id === 'string' && parseOrcaModelId(id) !== undefined
}

/** 生成稳定的 Session.modelId；拒绝会改变提供商边界的非法套餐 ID。 */
export function composeOrcaModelId(ref: OrcaModelReference): string {
  const id = `orca-${ref.packageId}/${ref.modelId}`
  const parsed = parseOrcaModelId(id)
  if (!parsed || parsed.packageId !== ref.packageId || parsed.modelId !== ref.modelId) {
    throw new TypeError('无效的 Orca 套餐模型引用')
  }
  return id
}

import type { SecretBinding } from '../domain/vault.js'

export interface ToolSecretInjection {
  input: unknown
  /** 仅用于当前调用输出脱敏，调用结束后不得持久化。 */
  secrets: readonly string[]
}

/** Gateway 在审批后提供秘密注入；Pi Runtime 不依赖具体保险库和凭据存储实现。 */
export interface ToolSecretProvider {
  injectSecrets(
    input: unknown,
    bindings: readonly SecretBinding[],
    context: { approvalId: string; runId: string; toolCallId: string },
  ): Promise<ToolSecretInjection>
}

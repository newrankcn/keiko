import type { Tool, ToolContext, ToolResult } from '@keiko/protocol'
import type { VaultService } from './vault-service.js'

const itemId = { type: 'string', minLength: 1, maxLength: 128, description: 'Existing vault item ID.' }

/** Agent First 保险库工具；秘密值只由审批安全输入提供，工具参数和结果只包含元数据。 */
export function createVaultTools(vault: VaultService): Tool[] {
  return [
    tool('vault_search', 'List all vault item metadata. Use before asking for a missing tool argument that may be stored in the vault, then compare every item name and description with the tool purpose, argument name, and task context. Returns metadata only, never secret values. Bind only one unambiguous match; ask the user to choose when matches are ambiguous.', 'read', {
      type: 'object', additionalProperties: false,
    }, async () => vault.search()),
    tool('vault_get', 'Get one vault item by ID. Returns metadata only, never the secret value.', 'read', {
      type: 'object', properties: { itemId }, required: ['itemId'], additionalProperties: false,
    }, async (input) => vault.get((input as { itemId: string }).itemId)),
    tool('vault_create', 'Create a vault item with a model-provided name and description. Names must be unique within the vault and are case-sensitive. The user supplies the secret once during approval.', 'write', {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 128 },
        description: { type: 'string', maxLength: 1000 },
      },
      required: ['name'],
    }, async (input, context) => vault.create(input as { name: string; description?: string }, context.approvalId)),
    tool('vault_update', 'Update vault item metadata or rotate its secret. Names must be unique within the vault and are case-sensitive. Set rotateSecret=true to request a new secret during approval.', 'write', {
      type: 'object',
      additionalProperties: false,
      properties: {
        itemId,
        name: { type: 'string', minLength: 1, maxLength: 128 },
        description: { type: 'string', maxLength: 1000 },
        rotateSecret: { type: 'boolean', description: 'Whether the user must provide a replacement secret during approval.' },
      },
      required: ['itemId'],
    }, async (input, context) => vault.update(input as {
      itemId: string; name?: string; description?: string; rotateSecret?: boolean
    }, context.approvalId)),
    tool('vault_delete', 'Permanently delete a vault item after user approval. Returns the deleted metadata only.', 'write', {
      type: 'object', properties: { itemId }, required: ['itemId'], additionalProperties: false,
    }, async (input, context) => vault.delete((input as { itemId: string }).itemId, context.approvalId)),
  ]
}

function tool(
  name: string,
  description: string,
  effect: 'read' | 'write',
  parameters: Record<string, unknown>,
  execute: (input: unknown, context: ToolContext) => Promise<unknown>,
): Tool {
  return {
    definition: { name, description, parameters, effect },
    version: '1.0.0',
    defaultPolicy: effect === 'write' ? 'ask' : 'allow',
    async execute(input, context): Promise<ToolResult> {
      const startedAt = Date.now()
      try {
        const value = await execute(input, context)
        return {
          toolCallId: context.toolCallId,
          status: 'succeeded',
          output: JSON.stringify(value),
          isTruncated: false,
          durationMs: Date.now() - startedAt,
        }
      } catch (error) {
        return {
          toolCallId: context.toolCallId,
          status: 'failed',
          output: error instanceof Error ? error.message : 'Vault operation failed',
          errorCode: (error as { code?: string }).code,
          isTruncated: false,
          durationMs: Date.now() - startedAt,
        }
      }
    },
  }
}

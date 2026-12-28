import {
  CONVERSATION_CONTEXT_PREFIX_ID_PREFIX,
  foldConversationContextPrefixEntries,
  isSyntheticContextPrefixEntryId,
  type ConversationContextPrefixEntry,
  type ConversationEntry,
} from '@keiko/protocol'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'

const VIRTUAL_MODEL_STATE_CUSTOM_TYPE = 'pi.virtual-model-state'
const CODEMODE_STORE_CUSTOM_TYPE = 'codemode-store'
const RUN_MARKER_CUSTOM_TYPE = 'keiko.run'

export { isSyntheticContextPrefixEntryId }

/** 将内存分支截断边界之前的 Pi SessionEntry 折叠为协议层最小前置状态列表。 */
export function foldSessionContextPrefixEntries(
  entries: readonly SessionEntry[],
): readonly ConversationContextPrefixEntry[] {
  return foldConversationContextPrefixEntries(entries as unknown as readonly ConversationEntry[])
}

/**
 * 将协议层前置折叠状态物化为带保留 ID 前缀且顺序串联的只读 Pi SessionEntry 链。
 * 该链仅用于内存只读路径视图（如模型推导、codemode store 重放），禁止进入真实 byId 或持久化落库。
 */
export function materializeContextPrefixEntries(
  prefixEntries: readonly ConversationContextPrefixEntry[],
): readonly SessionEntry[] {
  const result: SessionEntry[] = []
  let parentId: string | null = null
  for (let index = 0; index < prefixEntries.length; index += 1) {
    const item = prefixEntries[index]!
    const id = `${CONVERSATION_CONTEXT_PREFIX_ID_PREFIX}${index}`
    const entry = toSyntheticSessionEntry(item, id, parentId)
    result.push(entry)
    parentId = id
  }
  return result
}

function toSyntheticSessionEntry(
  item: ConversationContextPrefixEntry,
  id: string,
  parentId: string | null,
): SessionEntry {
  switch (item.kind) {
    case 'thinking_level_change':
      return {
        type: 'thinking_level_change',
        id,
        parentId,
        timestamp: item.timestamp,
        thinkingLevel: item.thinkingLevel,
      }
    case 'model_change':
      return {
        type: 'model_change',
        id,
        parentId,
        timestamp: item.timestamp,
        provider: item.provider,
        modelId: item.modelId,
      }
    case 'assistant_model_state':
      return {
        type: 'message',
        id,
        parentId,
        timestamp: item.timestamp,
        message: {
          role: 'assistant',
          content: [],
          api: item.api,
          provider: item.provider,
          model: item.model,
          usage: {
            input: item.usage.input,
            output: item.usage.output,
            cacheRead: item.usage.cacheRead,
            cacheWrite: item.usage.cacheWrite,
            totalTokens: item.usage.totalTokens,
            cost: { ...item.usage.cost },
          },
          stopReason: item.stopReason as 'stop' | 'length' | 'toolUse' | 'error' | 'aborted',
          timestamp: item.messageTimestamp,
        },
      } as SessionEntry
    case 'virtual_model_state':
      return {
        type: 'custom',
        id,
        parentId,
        timestamp: item.timestamp,
        customType: VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
        data: {
          provider: item.provider,
          modelId: item.modelId,
          state: item.state,
        },
      }
    case 'codemode_store':
      return {
        type: 'custom',
        id,
        parentId,
        timestamp: item.timestamp,
        customType: CODEMODE_STORE_CUSTOM_TYPE,
        data: {
          set: structuredClone(item.set),
          delete: [],
        },
      }
    case 'session_info':
      return {
        type: 'session_info',
        id,
        parentId,
        timestamp: item.timestamp,
        ...(item.name !== undefined ? { name: item.name } : {}),
      }
    case 'run_marker':
      return {
        type: 'custom',
        id,
        parentId,
        timestamp: item.timestamp,
        customType: RUN_MARKER_CUSTOM_TYPE,
        data: { runId: item.runId },
      }
  }
}

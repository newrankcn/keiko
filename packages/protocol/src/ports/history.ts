import type { HistoryAccess, HistoryFragment, HistoryGetInput, HistorySearchInput, HistorySearchResult, MemoryExplainInput, MemoryExplanation, RecallGetInput, RecallSearchInput, RecallSearchResult } from '../domain/history.js'
import type { MemoryFragment } from '../domain/memory.js'
import type { MemoryOperationGuard } from './memory.js'

/** 原文召回与解释入口；身份由调用适配层提供，历史读取逐次重新授权。 */
export interface MemoryRecallPort {
  search(access: HistoryAccess, input: RecallSearchInput, guard: MemoryOperationGuard): Promise<RecallSearchResult>
  get(access: HistoryAccess, input: RecallGetInput, guard: MemoryOperationGuard): Promise<MemoryFragment | HistoryFragment>
  explain(access: HistoryAccess, input: MemoryExplainInput, guard: MemoryOperationGuard): Promise<MemoryExplanation>
  searchHistory(access: HistoryAccess, input: HistorySearchInput, guard: MemoryOperationGuard): Promise<HistorySearchResult>
  getHistory(access: HistoryAccess, input: HistoryGetInput, guard: MemoryOperationGuard): Promise<HistoryFragment>
}

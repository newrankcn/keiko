import { useSyncExternalStore } from 'react'
import { systemUpdateStore } from '../models/gateway/system-updates.js'

/** 齿轮旁的更新入口与系统设置订阅同一个更新模型。 */
export function useSystemUpdates() {
  return useSyncExternalStore(systemUpdateStore.subscribe, systemUpdateStore.getSnapshot)
}

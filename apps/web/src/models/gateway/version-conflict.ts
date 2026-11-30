import { toast } from 'sonner'

/** 全仓统一识别的乐观锁版本冲突错误码集合（兼容通用码与各领域历史码）。 */
const VERSION_CONFLICT_CODES = new Set([
  'RESOURCE_VERSION_CONFLICT',
  'PRECONDITION_REQUIRED',
  'CONFIG_REVISION_CONFLICT',
  'MCP_VERSION_CONFLICT',
  'MEMORY_VERSION_CONFLICT',
  'PLAN_VERSION_CONFLICT',
  'HISTORY_VERSION_CONFLICT',
])

/** 判断异常是否属于乐观锁版本冲突或缺少版本前置条件。 */
export function isVersionConflictError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && VERSION_CONFLICT_CODES.has(code)
}

/** 生成统一面向用户的冲突提示文案，明确说明未提交生效并引导刷新。 */
export function getVersionConflictMessage(resourceLabel = '当前内容'): string {
  return `${resourceLabel}已被其他窗口或成员修改，本次保存未生效。请刷新最新数据后重试。`
}

/** 快捷操作冲突提示：弹出带一键「刷新」动作按钮的错误 Toast。 */
export function notifyVersionConflict(options: {
  resourceLabel?: string
  onRefresh: () => void | Promise<void>
}): void {
  toast.error(getVersionConflictMessage(options.resourceLabel), {
    action: {
      label: '刷新',
      onClick: () => {
        void Promise.resolve(options.onRefresh()).catch(() => undefined)
      },
    },
  })
}

import { useState } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from './button.js'

export interface VersionConflictBannerProps {
  /** 冲突提示正文；省略时使用默认提示。 */
  message?: string
  /** 点击「刷新最新数据」的回调；支持异步刷新并展示加载态。 */
  onRefresh: () => void | Promise<void>
  /** 外部提交中时禁用刷新按钮，避免并发覆盖状态。 */
  disabled?: boolean
}

/**
 * 表单/弹窗内联版本冲突提示条。
 * 发生乐观锁冲突时保留用户未提交草稿，引导用户一键刷新最新数据后再重新修改。
 */
export function VersionConflictBanner({
  message = '内容已被其他窗口或成员修改，当前编辑已保留。请刷新最新数据后再提交。',
  onRefresh,
  disabled = false,
}: VersionConflictBannerProps) {
  const [refreshing, setRefreshing] = useState(false)

  async function handleRefresh() {
    if (refreshing || disabled) return
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-xs text-destructive"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="leading-5">{message}</span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || refreshing}
        onClick={() => { void handleRefresh() }}
        className="shrink-0 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
      >
        <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        {refreshing ? '刷新中…' : '刷新最新数据'}
      </Button>
    </div>
  )
}

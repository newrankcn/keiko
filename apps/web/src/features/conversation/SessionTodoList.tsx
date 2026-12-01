import { useState } from 'react'
import { Ban, Check, Circle, ListTodo, Loader2 } from 'lucide-react'
import type { TodoItem } from '@keiko/protocol/domain'
import type { PendingConversationInput } from './useConversationSubmission.js'
import { appStore } from '../../models/workspace/app-store.js'
import { Trace } from '../../ui/trace.js'
import { useStore } from 'zustand'

const STATUS_LABELS: Record<TodoItem['status'], string> = {
  pending: '待办', in_progress: '进行中', completed: '已完成', cancelled: '已取消',
}

/**
 * 当前活跃 Run 接管的任务组实时进度面板；直接消费服务端任务组投影。
 * 停止、结束或无关 Run 期间自动收起，历史与暂停任务统一由顶栏“任务规划”入口查看。
 */
export function SessionTodoList({ sessionId, pendingInput }: {
  sessionId: string | null
  pendingInput: PendingConversationInput | null
}) {
  const storedSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const currentTaskGroup = useStore(appStore, (state) => state.currentTaskGroup)
  const activeRun = useStore(appStore, (state) => state.activeRun)
  const [expanded, setExpanded] = useState(true)

  if (
    !sessionId ||
    storedSessionId !== sessionId ||
    !currentTaskGroup ||
    currentTaskGroup.sessionId !== sessionId ||
    currentTaskGroup.status !== 'active' ||
    !activeRun ||
    activeRun.sessionId !== sessionId ||
    currentTaskGroup.lastRunId !== activeRun.id ||
    activeRun.status === 'cancelling' ||
    (pendingInput?.sessionId === sessionId && !pendingInput.isControl)
  ) {
    return null
  }

  const { todos, title } = currentTaskGroup
  if (!todos.length || todos.every((todo) => todo.status === 'completed' || todo.status === 'cancelled')) return null

  const total = todos.filter((todo) => todo.status !== 'cancelled').length
  const completed = todos.filter((todo) => todo.status === 'completed').length
  const percentage = total ? Math.round(completed / total * 100) : 0
  const running = activeRun.status === 'running'
  const stateLabel = activeRun.status === 'waiting_approval' ? '等待审批'
    : activeRun.status === 'waiting_input' ? '等待回答'
    : activeRun.status === 'pending' ? '等待执行' : null

  return <section aria-label="任务规划" className="shrink-0 px-4 pt-2">
    <div className="mx-auto max-w-[780px] rounded-lg border border-border/70 bg-card px-2 py-1.5">
      <Trace
        label={title ? `任务规划 · ${title}` : '任务规划'}
        icon={ListTodo}
        open={expanded}
        onOpenChange={setExpanded}
        contentClassName="px-1 pt-2 pb-0.5"
        trailing={<>
          {stateLabel && <span className="shrink-0 text-[11px] text-muted-foreground">{stateLabel}</span>}
          <span className="shrink-0 text-muted-foreground tabular-nums">{completed}/{total} · {percentage}%</span>
        </>}
        between={
          <div className="px-1.5 pb-1 pt-0.5">
            <div role="progressbar" aria-label="任务完成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}
              aria-valuetext={`已完成 ${completed} 项，共 ${total} 项`} className="h-1 overflow-hidden rounded-full bg-secondary">
              <div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${percentage}%` }} />
            </div>
          </div>
        }
      >
        <ol className="max-h-48 space-y-1 overflow-y-auto text-[12px] text-foreground scrollbar-thin">
          {todos.map((todo, index) => {
            const Icon = todo.status === 'completed' ? Check : todo.status === 'cancelled' ? Ban
              : todo.status === 'in_progress' ? Loader2 : Circle
            const status = todo.status === 'in_progress' && !running ? '等待中' : STATUS_LABELS[todo.status]
            return <li key={`${index}:${todo.content}`} className="flex min-w-0 items-start gap-2 py-0.5">
              <span aria-hidden="true" className="w-5 shrink-0 text-right text-muted-foreground tabular-nums">{index + 1}.</span>
              <Icon aria-hidden="true" className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${todo.status === 'completed' ? 'text-emerald-600 dark:text-emerald-400'
                : todo.status === 'in_progress' ? `text-primary ${running ? 'animate-spin motion-reduce:animate-none' : ''}` : 'text-muted-foreground'}`} />
              <span className={`min-w-0 flex-1 break-words ${todo.status === 'completed' || todo.status === 'cancelled' ? 'text-muted-foreground line-through' : ''}`}>
                <span className="sr-only">{status}：</span>{todo.content}
              </span>
            </li>
          })}
        </ol>
      </Trace>
    </div>
  </section>
}

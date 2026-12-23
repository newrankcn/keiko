import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { toast } from 'sonner'
import { useStore } from 'zustand'
import type { WebReplyTarget } from '@keiko/protocol/domain'
import { gatewayClient } from '../../models/gateway/api.js'
import { replyAddress, replyTargetLabel, resolveReplySelection } from '../../models/conversation/channel-replies.js'
import { promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'

/** 按草稿保留同步选择，切换会话后先重新核验可用地址，再允许提交。 */
export function useChannelReplies(draftKey: string, sessionId: string | undefined, shared: boolean, latestRunId?: string | null) {
  const selection = useStore(promptDraftStore, (state) => state.drafts[draftKey]?.reply)
  const [available, setAvailable] = useState<{ sessionId: string; targets: readonly WebReplyTarget[] } | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((value) => value + 1), [])
  useEffect(() => {
    setAvailable((previous) => previous?.sessionId === sessionId ? previous : null)
    if (!sessionId) return
    const controller = new AbortController()
    void gatewayClient.getSessionReplyTargets(sessionId, controller.signal).then((targets) => {
      if (controller.signal.aborted) return
      const store = promptDraftStore.getState()
      store.setReply(draftKey, resolveReplySelection(sessionId, shared, targets, store.drafts[draftKey]?.reply))
      setAvailable({ sessionId, targets })
    }).catch((error: Error) => {
      if (controller.signal.aborted) return
      promptDraftStore.getState().setReply(draftKey, { sessionId, selected: null, manual: true })
      setAvailable({ sessionId, targets: [] })
      toast.error(`同步目标加载失败：${error.message}`)
    })
    window.addEventListener('focus', refresh)
    return () => { controller.abort(); window.removeEventListener('focus', refresh) }
  }, [draftKey, sessionId, shared, latestRunId, revision, refresh])

  const current = sessionId && available?.sessionId === sessionId ? available : null
  const targets = current?.targets ?? []
  const single = !shared && targets.length === 1
  const selected = useMemo(() => current
    ? resolveReplySelection(current.sessionId, shared, current.targets, selection).selected
    : null, [current, shared, selection])
  const select = (target: WebReplyTarget | null) => {
    if (current) promptDraftStore.getState().setReply(draftKey, { sessionId: current.sessionId, selected: target, manual: true })
  }
  return {
    targets, single, selected, select,
    loading: Boolean(sessionId && !current),
    invalidate: () => { select(null); refresh() },
  }
}

/** 独立会话可直接勾选，其他会话每轮显式选择一个外部目标。Web 始终展示回答。 */
export function ChannelReplyControl({ replies, disabled }: {
  replies: ReturnType<typeof useChannelReplies>
  disabled: boolean
}) {
  const { targets, selected, single, select } = replies
  const first = targets[0]
  if (!first) return null
  if (single) {
    const label = `同步回复至 ${replyTargetLabel(first)}`
    return <label title={label} className="flex h-7 min-w-8 max-w-[min(16rem,65vw)] items-center gap-1.5 text-xs text-foreground/85">
      <input type="checkbox" className="size-3.5 shrink-0 accent-primary" disabled={disabled} checked={!!selected}
        onChange={(event) => select(event.target.checked ? first : null)} />
      <span className="min-w-0 truncate">{label}</span>
    </label>
  }
  const label = selected ? `同步至 ${replyTargetLabel(selected)}` : '同步回复'
  return <div className={`flex h-7 max-w-[min(16rem,65vw)] items-center rounded-full border border-border bg-secondary/60 text-xs ${selected ? 'min-w-19' : 'min-w-12'}`}>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger type="button" disabled={disabled} title={label}
        className="flex h-full min-w-0 items-center gap-1 rounded-full px-2.5 hover:bg-accent disabled:opacity-50">
        <span className="min-w-0 truncate">{label}</span><ChevronDown className="size-3 shrink-0" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="max-h-64 max-w-[min(24rem,90vw)] overflow-y-auto">
        <DropdownMenuRadioGroup value={targets.find((target) => selected && replyAddress(selected) === replyAddress(target))?.inboxId ?? ''}
          onValueChange={(value) => select(targets.find((target) => target.inboxId === value) ?? null)}>
          {targets.map((target) => <DropdownMenuRadioItem key={target.inboxId} value={target.inboxId}>
            <span className="break-all">{replyTargetLabel(target)}</span>
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    {selected && <button type="button" aria-label="取消同步回复" disabled={disabled} onClick={() => select(null)}
      className="mr-1 shrink-0 rounded-full p-1 hover:bg-accent"><X className="size-3" /></button>}
  </div>
}

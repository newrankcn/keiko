import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionFilePage } from '@keiko/protocol/domain'
import { FolderTree, RefreshCw } from 'lucide-react'
import { useStore } from 'zustand'
import { gatewayClient } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../../ui/dialog.js'
import { IconButton } from '../../ui/icon-button.js'
import { SessionFileCards } from './MessageAttachments.js'

/** 在会话标题栏打开历史资源，不承担聊天附件上传。由调用方按会话 ID 隔离弹窗。 */
export function SessionFilesButton({ sessionId, isGatewayHealthy }: { sessionId: string; isGatewayHealthy: boolean }) {
  return <Dialog>
    <DialogTrigger asChild>
      <IconButton type="button" size="icon-sm" aria-label="会话文件" className="text-muted-foreground hover:text-foreground">
        <FolderTree className="size-4" aria-hidden="true" />
      </IconButton>
    </DialogTrigger>
    <DialogContent className="flex max-h-[85dvh] w-[calc(100%_-_2rem)] flex-col gap-2">
      <DialogTitle>会话文件</DialogTitle>
      <DialogDescription>已发送的文件和助手生成的产物。在输入框键入 @ 可引用文件。</DialogDescription>
      <SessionFilesPanel sessionId={sessionId} isGatewayHealthy={isGatewayHealthy} />
    </DialogContent>
  </Dialog>
}

/** 只在弹窗内加载已送达资料；关闭或切换会话时取消分页请求。 */
function SessionFilesPanel({ sessionId, isGatewayHealthy }: { sessionId: string; isGatewayHealthy: boolean }) {
  const [files, setFiles] = useState<SessionFilePage>({ items: [], nextCursor: null })
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const deliveryKey = useStore(appStore, (state) => {
    if (state.conversationSessionId !== sessionId) return ''
    const latest = state.conversationRuns.at(-1)
    if (!latest) return ''
    return JSON.stringify([latest.run.id, latest.run.status,
      latest.messages.flatMap((item) => item.attachments?.map((file) => file.id) ?? []),
      latest.tools.flatMap((item) => item.result?.attachments?.map((file) => file.id) ?? [])])
  })

  const refresh = useCallback(async (cursor?: string) => {
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    setFailed(false)
    setLoading(isGatewayHealthy)
    if (!isGatewayHealthy) return
    try {
      const page = await gatewayClient.listSessionFilePage(sessionId, cursor ? { cursor } : {}, request.signal)
      if (!request.signal.aborted) setFiles((previous) => cursor
        ? { items: [...previous.items, ...page.items], nextCursor: page.nextCursor } : page)
    } catch {
      if (!request.signal.aborted) setFailed(true)
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }, [sessionId, isGatewayHealthy])

  useEffect(() => {
    void refresh()
    return () => pending.current?.abort()
  }, [refresh, deliveryKey])

  return <section aria-label="文件列表" className="flex min-h-0 flex-1 flex-col overflow-auto">
    <div className="mb-1 flex justify-end">
      <Button type="button" size="sm" variant="ghost" aria-label="刷新会话文件" title="刷新" disabled={loading || !isGatewayHealthy}
        onClick={() => void refresh()}><RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /></Button>
    </div>
    {!isGatewayHealthy ? <p role="status" className="text-xs text-muted-foreground">服务未连接，连接后将自动刷新。</p>
      : failed ? <p role="status" className="mb-3 text-xs text-destructive">会话文件加载失败，请刷新重试。</p>
        : files.items.length === 0 && <p role="status" className="text-xs text-muted-foreground">{loading ? '正在加载…' : '还没有文件'}</p>}
    <SessionFileCards sessionId={sessionId} files={files.items} />
    {files.nextCursor && !failed && <Button type="button" size="sm" variant="ghost" className="mt-2 self-start" disabled={loading || !isGatewayHealthy}
      onClick={() => void refresh(files.nextCursor ?? undefined)}>{loading ? '正在加载…' : '加载更多'}</Button>}
  </section>
}

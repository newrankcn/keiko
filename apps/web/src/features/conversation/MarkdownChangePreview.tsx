import { useEffect, useState } from 'react'
import { resolveSessionPermissionMode, type AccessMode, type Session } from '@keiko/protocol/domain'
import type { AgentSummary } from '@keiko/protocol/gateway'
import { Loader2 } from 'lucide-react'
import { gatewayClient } from '../../models/gateway/api.js'
import { MarkdownContent } from '../../ui/MarkdownContent.js'

/** 当前会话的宿主文件查看权限及工作区根，不使用历史 Run 或文件管理器的浏览起点。 */
export interface MarkdownChangePreviewContext {
  session: Pick<Session, 'id' | 'agentId' | 'executionMode' | 'permissionMode'> | null
  agent: Pick<AgentSummary, 'id' | 'executionMode' | 'accessMode'> | null
  roots: readonly { path: string }[]
  canReadFileManager: boolean
  canFullAccess: boolean
}

interface PreviewTarget {
  agentId: string
  sessionId: string
  directory: string
  path: string
}

type PreviewResult = { content: string } | { error: string }

/** 只匹配工具记录的绝对路径。真实路径与敏感目录由 Gateway 再校验。 */
export function resolveMarkdownChangePreview(context: MarkdownChangePreviewContext, path: string):
  { target: PreviewTarget; accessMode: AccessMode } | { error: string } {
  const { session, agent, roots, canReadFileManager, canFullAccess } = context
  if (session?.executionMode === 'sandbox' || agent?.executionMode === 'sandbox') {
    return { error: '沙盒会话不能预览宿主文件。' }
  }
  if (!canReadFileManager) return { error: '当前账号没有查看本地文件的权限。' }
  if (!session || !agent || session.agentId !== agent.id) {
    return { error: '当前会话不可用，无法预览文件。' }
  }

  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)
  const compare = (value: string) => windows ? value.replaceAll('\\', '/').toLowerCase() : value
  const file = compare(path)
  let directory: string | undefined
  let longest = 0
  if ((windows || file.startsWith('/')) && !file.split('/').includes('..')) {
    for (const root of roots) {
      const prefix = `${compare(root.path).replace(/\/+$/, '')}/`
      if (prefix.length > longest && file.length > prefix.length && file.startsWith(prefix)) {
        directory = root.path
        longest = prefix.length
      }
    }
  }
  if (!directory) return { error: '文件不在当前工作目录或项目文件夹中，无法预览。' }

  return {
    target: { agentId: agent.id, sessionId: session.id, directory, path },
    accessMode: canFullAccess ? resolveSessionPermissionMode(session, agent) : 'auto',
  }
}

/** 只读当前正文，返回取消函数；即使请求在取消后才完成，也不交付结果。 */
export function loadMarkdownChangePreview({ agentId, sessionId, directory, path }: PreviewTarget,
  onResult: (result: PreviewResult) => void): () => void {
  const controller = new AbortController()
  void gatewayClient.getFilePreview(agentId, directory, path, controller.signal, { sessionId }).then(
    (file) => {
      if (controller.signal.aborted) return
      onResult(file.format === 'markdown' ? { content: file.content } : { error: '当前文件不是可预览的 Markdown。' })
    },
    (cause: unknown) => {
      if (controller.signal.aborted) return
      onResult({ error: cause instanceof Error ? cause.message : '无法读取当前文件。' })
    },
  )
  return () => controller.abort()
}

/** 仅在激活的预览视图挂载，目标或有效权限改变时丢弃旧正文。 */
export function MarkdownChangePreview({ context, path }: { context: MarkdownChangePreviewContext; path: string }) {
  const source = resolveMarkdownChangePreview(context, path)
  if ('error' in source) return <PreviewError message={source.error} />
  return <CurrentMarkdown key={JSON.stringify(source)} {...source.target} />
}

function CurrentMarkdown({ agentId, sessionId, directory, path }: PreviewTarget) {
  const [result, setResult] = useState<PreviewResult | null>(null)
  useEffect(() => loadMarkdownChangePreview({ agentId, sessionId, directory, path }, setResult), [agentId, sessionId, directory, path])

  if (!result) return <div role="status" className="flex flex-1 items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
    正在读取当前文件…
  </div>
  if ('error' in result) return <PreviewError message={result.error} />
  return <div className="min-h-0 flex-1 overflow-auto [&_.conversation-markdown]:[overflow-wrap:anywhere]">
    <article aria-label="当前文件预览" className="mx-auto w-full max-w-3xl px-6 py-5">
      {result.content
        ? <MarkdownContent variant="document" passive text={result.content} />
        : <p className="text-xs text-muted-foreground">（空 Markdown 文件）</p>}
    </article>
  </div>
}

function PreviewError({ message }: { message: string }) {
  return <div role="alert" className="flex flex-1 items-center justify-center p-6 text-center text-xs text-destructive">
    <p className="min-w-0 max-w-md [overflow-wrap:anywhere]">{message}</p>
  </div>
}

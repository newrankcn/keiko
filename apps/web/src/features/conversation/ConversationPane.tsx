import type { ReactNode } from 'react'

/** 会话内容区固定承载顶栏、时间线、审批、输入和工作区终端，不开放替换。 */
export function ConversationPane({ header, timeline, composer, terminal }: {
  header: ReactNode; timeline: ReactNode; composer: ReactNode; terminal?: ReactNode
}) {
  return <main className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
    {header}{timeline}{composer}{terminal}
  </main>
}
